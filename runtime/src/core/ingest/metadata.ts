// Offline ingestion: reads Salesforce object metadata from a directory or a zip, in either layout:
//   source format (SFDX):  .../objects/Account/Account.object-meta.xml
//                          .../objects/Account/fields/Region__c.field-meta.xml
//   Metadata API format:   .../objects/Account.object   (fields nested inside)
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { Inflate, strFromU8 } from 'fflate';
import type { Field, FlsGrant, FlsPrincipalKind, ObjectKind, OrgModel, RelationshipKind, SharingEvidence, SObject } from '../model.ts';
import {
  SCHEMA_VERSION,
  buildRelationships,
  classifyByName,
  emptySharing,
  isCustomKind,
  namespaceOf,
  notPermissionableFls,
  resolveControlledBy,
  sortModel,
  unknownFls,
} from '../model.ts';
import { EXTERNAL_UNKNOWN_NOTE, evidence, reconcile } from '../sharing.ts';

const MAX_FILES = 200_000;
const MAX_TOTAL_BYTES = 400 * 1024 * 1024;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;

const OBJECT_FILE = /(?:^|\/)objects\/([^/]+)\/\1\.object-meta\.xml$/;
const FIELD_FILE = /(?:^|\/)objects\/([^/]+)\/fields\/([^/]+)\.field-meta\.xml$/;
const MDAPI_OBJECT_FILE = /(?:^|\/)objects\/([^/]+)\.object$/;
const PROFILE_FILE = /(?:^|\/)profiles\/([^/]+)\.(?:profile-meta\.xml|profile)$/;
const PERMSET_FILE = /(?:^|\/)permissionsets\/([^/]+)\.(?:permissionset-meta\.xml|permissionset)$/;

type XmlNode = Record<string, unknown>;

/**
 * File names of standard profiles in retrieved metadata, mapped to the Profile.Name a live org reports,
 * so offline and live FLS name the same principal. Other profiles are retrieved under their own name.
 */
export const STANDARD_PROFILE_NAMES: Readonly<Record<string, string>> = {
  Admin: 'System Administrator',
  Standard: 'Standard User',
  ReadOnly: 'Read Only',
  ContractManager: 'Contract Manager',
  MarketingProfile: 'Marketing User',
  SolutionManager: 'Solution Manager',
  StandardAul: 'Standard Platform User',
};

// processEntities stays off so a crafted file cannot expand entities; values are read as plain text.
const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: false,
  isArray: (name) => name === 'fields' || name === 'fieldPermissions' || name === 'value',
});

export interface MetadataFile {
  /** Path relative to the source root, with forward slashes. */
  path: string;
  text: string;
}

function relevant(p: string): boolean {
  return (
    OBJECT_FILE.test(p) ||
    FIELD_FILE.test(p) ||
    MDAPI_OBJECT_FILE.test(p) ||
    PROFILE_FILE.test(p) ||
    PERMSET_FILE.test(p)
  );
}

/**
 * Returns the path to match against, or null when the file is not object metadata. A bare objects
 * folder (or a zip of one) has no "objects/" segment in its paths, so one is added for matching.
 */
function metadataPath(raw: string): string | null {
  const p = raw.split('\\').join('/');
  if (relevant(p)) return p;
  return relevant(`objects/${p}`) ? `objects/${p}` : null;
}

async function walk(root: string): Promise<MetadataFile[]> {
  const out: MetadataFile[] = [];
  let seen = 0;
  let bytes = 0;
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.sfdx' || entry.name === '.sf') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
        if (++seen > MAX_FILES) throw new Error(`More than ${MAX_FILES} files under ${root}; point at the objects folder instead.`);
        const matched = metadataPath(path.relative(root, full).split(path.sep).join('/'));
        if (!matched) continue;
        const text = await readFile(full, 'utf8');
        bytes += text.length;
        if (bytes > MAX_TOTAL_BYTES) throw new Error('Object metadata exceeds 400 MB; load a smaller part of the project.');
        out.push({ path: matched, text });
      }
    }
  };
  await visit(root);
  return out;
}

async function readZip(file: string): Promise<MetadataFile[]> {
  const info = await stat(file);
  if (info.size > MAX_ZIP_BYTES) throw new Error(`Zip is larger than ${MAX_ZIP_BYTES / 1024 / 1024} MB.`);
  return unzipMetadata(new Uint8Array(await readFile(file)), file);
}

const ZIP_CHUNK = 16 * 1024;

/** A size limit hit while inflating, as opposed to a corrupt entry. */
class ZipLimitError extends Error {}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  originalSize: number;
  localOffset: number;
}

/**
 * Lists the entries of a zip from its central directory (zip64 included). Entry boundaries come from
 * the sizes and offsets recorded there, never from scanning the data for a signature: an entry written
 * with a data descriptor (Java's ZipOutputStream, a writer streaming to a pipe) has no size in its local
 * header, and its compressed bytes can contain PK\x03\x04 by chance.
 */
function zipEntries(data: Uint8Array, name: string): ZipEntry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const corrupt = (what: string): never => {
    throw new Error(`${name} is not a readable zip archive: ${what}.`);
  };
  const u16 = (at: number) => (at + 2 <= data.length ? view.getUint16(at, true) : corrupt('it is truncated'));
  const u32 = (at: number) => (at + 4 <= data.length ? view.getUint32(at, true) : corrupt('it is truncated'));
  const u64 = (at: number) => {
    const v = at + 8 <= data.length ? view.getBigUint64(at, true) : corrupt('it is truncated');
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : corrupt('a size or offset is out of range');
  };

  // The end-of-central-directory record is in the last 22 + 65535 (comment) bytes.
  let eocd = -1;
  for (let at = data.length - 22; at >= 0 && at >= data.length - 22 - 0xffff; at--) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) throw new Error(`${name} is neither a folder nor a zip archive.`);
  let count = u16(eocd + 10);
  let offset = u32(eocd + 16);
  const zip64 = eocd >= 20 && u32(eocd - 20) === 0x07064b50;
  if (zip64) {
    const record = u64(eocd - 12);
    if (u32(record) !== 0x06064b50) corrupt('the zip64 end-of-directory record is missing');
    count = u64(record + 32);
    offset = u64(record + 48);
  }

  const entries: ZipEntry[] = [];
  for (let i = 0, at = offset; i < count; i++) {
    if (u32(at) !== 0x02014b50) corrupt('a central directory record is damaged');
    const flags = u16(at + 8);
    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const commentLength = u16(at + 32);
    if (at + 46 + nameLength > data.length) corrupt('it is truncated');
    const rawName = data.subarray(at + 46, at + 46 + nameLength);
    // Bit 11 marks a UTF-8 name; otherwise the name is CP437, which agrees with Latin-1 for ASCII.
    const entryName = flags & 0x0800 ? strFromU8(rawName) : strFromU8(rawName, true);
    let compressedSize = u32(at + 20);
    let originalSize = u32(at + 24);
    let localOffset = u32(at + 42);
    if (compressedSize === 0xffffffff || originalSize === 0xffffffff || localOffset === 0xffffffff) {
      // The zip64 extra field holds, in this order, only the values whose 32-bit field is all ones.
      const extraEnd = at + 46 + nameLength + extraLength;
      for (let x = at + 46 + nameLength; x + 4 <= extraEnd; x += 4 + u16(x + 2)) {
        if (u16(x) !== 1) continue;
        let field = x + 4;
        if (originalSize === 0xffffffff) (originalSize = u64(field)), (field += 8);
        if (compressedSize === 0xffffffff) (compressedSize = u64(field)), (field += 8);
        if (localOffset === 0xffffffff) localOffset = u64(field);
        break;
      }
    }
    entries.push({ name: entryName, method: u16(at + 10), flags, compressedSize, originalSize, localOffset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Inflates the object metadata entries of a zip. Entries are found through the central directory, and
 * only matching entries are inflated; nothing is written to disk, so entry paths cannot escape. Each
 * entry's compressed bytes are fed in small chunks and the bytes it actually inflates to are counted as
 * they come, so an entry that expands past the size it declares, or past `maxTotalBytes` (400 MB) in
 * all, is stopped after one chunk instead of being decoded to the end. Each entry counts at least its
 * compressed size, so entries that share bytes which inflate to almost nothing cannot make the reader
 * decode the same data without end. Entries that share their bytes are each counted. As with any zip
 * reader, of two entries with the same name the later one is kept. Exposed for tests.
 */
export function unzipMetadata(data: Uint8Array, name = 'The file', maxTotalBytes = MAX_TOTAL_BYTES): MetadataFile[] {
  // A zip starts with a local file header, or is empty and holds only the end-of-directory record.
  const sig = data.length >= 4 ? (data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! << 24)) >>> 0 : 0;
  if (sig !== 0x04034b50 && sig !== 0x06054b50) throw new Error(`${name} is neither a folder nor a zip archive.`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tooLarge = () => new ZipLimitError(`Object metadata in the zip expands beyond ${Math.round(maxTotalBytes / 1024 / 1024)} MB.`);
  const out = new Map<string, MetadataFile>();
  let total = 0;
  for (const entry of zipEntries(data, name)) {
    const matched = metadataPath(entry.name);
    if (!matched) continue;
    const at = entry.localOffset;
    if (at + 30 > data.length || view.getUint32(at, true) !== 0x04034b50) {
      throw new Error(`${name} is not a readable zip archive: the local header of ${entry.name} is missing.`);
    }
    const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
    const end = start + entry.compressedSize;
    if (end > data.length) throw new Error(`${name} is not a readable zip archive: ${entry.name} is truncated.`);
    if (entry.flags & 0x0001) throw new Error(`${entry.name} in the zip is encrypted.`);
    const compressed = data.subarray(start, end);

    if (entry.method === 0) {
      // A stored entry is copied at its compressed size, whatever size it declares.
      total += compressed.length;
      if (total > maxTotalBytes) throw tooLarge();
      out.set(entry.name, { path: matched, text: strFromU8(compressed) });
      continue;
    }
    if (entry.method !== 8) throw new Error(`${entry.name} in the zip uses compression method ${entry.method}; only stored and deflated entries can be read.`);

    const chunks: Uint8Array[] = [];
    const before = total;
    total = before + compressed.length;
    if (total > maxTotalBytes) throw tooLarge();
    let entryBytes = 0;
    let finished = false;
    const inflate = new Inflate((chunk, final) => {
      entryBytes += chunk.length;
      total = before + Math.max(compressed.length, entryBytes);
      if (entryBytes > entry.originalSize) throw new ZipLimitError(`${entry.name} in the zip inflates to more than the ${entry.originalSize} bytes it declares.`);
      if (total > maxTotalBytes) throw tooLarge();
      chunks.push(chunk);
      if (final) finished = true;
    });
    try {
      if (compressed.length === 0) inflate.push(compressed, true);
      for (let pos = 0; pos < compressed.length; pos += ZIP_CHUNK) {
        inflate.push(compressed.subarray(pos, pos + ZIP_CHUNK), pos + ZIP_CHUNK >= compressed.length);
      }
    } catch (err) {
      if (err instanceof ZipLimitError) throw err;
      throw new Error(`Could not inflate ${entry.name} from the zip: ${(err as Error).message}`);
    }
    if (!finished) throw new Error(`Could not inflate ${entry.name} from the zip: unexpected end of data.`);
    const bytes = new Uint8Array(entryBytes);
    let pos = 0;
    for (const c of chunks) {
      bytes.set(c, pos);
      pos += c.length;
    }
    out.set(entry.name, { path: matched, text: strFromU8(bytes) });
  }
  return [...out.values()];
}

// Entity expansion is off in the parser, so the predefined entities and character references are decoded here.
const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };
const decode = (s: string): string =>
  s.replace(/&(?:lt|gt|quot|apos|amp|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, (m) => {
    if (m[1] !== '#') return ENTITIES[m]!;
    const code = m[2] === 'x' ? parseInt(m.slice(3, -1), 16) : parseInt(m.slice(2, -1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

/** The root element as a node. An element with no children parses to '', which is still present, just empty. */
function element(root: XmlNode, name: string): XmlNode | undefined {
  const v = root[name];
  if (v === '') return {};
  return v && typeof v === 'object' ? (v as XmlNode) : undefined;
}

function text(node: XmlNode | undefined, key: string): string | null {
  const v = node?.[key];
  if (typeof v === 'string') return v === '' ? null : decode(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}
const bool = (node: XmlNode | undefined, key: string): boolean => text(node, key) === 'true';
const num = (node: XmlNode | undefined, key: string): number | null => {
  const v = text(node, key);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A size: a whole number that is not negative, or null. Snapshots are refused when a size is anything else. */
const wholeNum = (node: XmlNode | undefined, key: string): number | null => {
  const n = num(node, key);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
};

const RELATIONSHIP_TYPES: Record<string, RelationshipKind> = {
  Lookup: 'lookup',
  MasterDetail: 'masterDetail',
  Hierarchy: 'hierarchy',
  ExternalLookup: 'externalLookup',
  IndirectLookup: 'indirectLookup',
  MetadataRelationship: 'lookup',
};

function fieldFromXml(objectName: string, node: XmlNode, fallbackName: string): Field {
  const apiName = text(node, 'fullName') ?? fallbackName;
  const type = text(node, 'type') ?? 'Unknown';
  const kind = Object.hasOwn(RELATIONSHIP_TYPES, type) ? RELATIONSHIP_TYPES[type]! : null;
  const childName = text(node, 'relationshipName');
  let referenceTo: string[] = [];
  if (kind) {
    const target = text(node, 'referenceTo');
    // A Hierarchy field has no referenceTo in XML: it always points at its own object (User).
    referenceTo = target ? [target] : kind === 'hierarchy' ? [objectName] : [];
  }
  const securityClassification = text(node, 'securityClassification');
  const complianceRaw = text(node, 'complianceGroup');
  const complianceGroup = complianceRaw
    ? complianceRaw.split(';').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const valueSetNode = node.valueSet as XmlNode | undefined;
  const valueSetDef = valueSetNode?.valueSetDefinition as XmlNode | undefined;
  const rawPickValues = (valueSetDef?.value as XmlNode[] | undefined) ?? [];
  const picklistValues = rawPickValues
    .map((v) => {
      const val = text(v, 'fullName');
      if (!val) return null;
      return {
        value: val,
        label: text(v, 'label') ?? val,
        active: text(v, 'isActive') !== 'false',
        defaultValue: text(v, 'default') === 'true',
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  return {
    apiName,
    label: text(node, 'label'),
    type,
    custom: apiName.endsWith('__c'),
    required: kind === 'masterDetail' || bool(node, 'required'),
    unique: bool(node, 'unique'),
    externalId: bool(node, 'externalId'),
    calculated: text(node, 'formula') !== null || type === 'Summary',
    length: wholeNum(node, 'length'),
    precision: wholeNum(node, 'precision'),
    scale: wholeNum(node, 'scale'),
    description: text(node, 'description'),
    referenceTo,
    // In metadata XML, <relationshipName> names the related list on the PARENT (e.g. "Milestones").
    // The name used from the child towards the parent is derived from the field name.
    relationshipName: referenceTo.length > 0 ? apiName.replace(/__c$/, '__r') : null,
    childRelationshipName: referenceTo.length > 0 && childName ? (apiName.endsWith('__c') ? `${childName}__r` : childName) : null,
    relationshipKind: referenceTo.length > 0 ? kind : null,
    cascadeDelete: kind === 'masterDetail' || text(node, 'deleteConstraint') === 'Cascade',
    ...(securityClassification ? { securityClassification } : {}),
    ...(complianceGroup && complianceGroup.length > 0 ? { complianceGroup } : {}),
    ...(picklistValues.length > 0 ? { picklistValues } : {}),
  };
}

/**
 * The Name field of a custom object is declared by <nameField> in the object file, not as a field
 * file. It is a Text field of 80 characters that every record must have, or an Auto Number.
 */
function nameFieldFromXml(node: XmlNode | undefined): Field | null {
  if (!node) return null;
  const type = text(node, 'type') ?? 'Text';
  const isText = type === 'Text';
  return {
    apiName: 'Name',
    label: text(node, 'label'),
    type,
    custom: false,
    required: isText,
    unique: false,
    externalId: false,
    calculated: false,
    length: isText ? 80 : null,
    precision: null,
    scale: null,
    description: text(node, 'description'),
    referenceTo: [],
    relationshipName: null,
    childRelationshipName: null,
    relationshipKind: null,
    cascadeDelete: false,
  };
}

interface Draft {
  apiName: string;
  objectNode: XmlNode | null;
  objectFile: string | null;
  fields: Map<string, Field>;
}

/** Builds a model from already-read metadata files. Exposed so tests need no file system. */
export function modelFromMetadataFiles(
  files: MetadataFile[],
  source: { label: string; location: string | null },
): OrgModel {
  const warnings: string[] = [];
  const drafts = new Map<string, Draft>();
  const flsByField = new Map<string, Map<string, FlsGrant>>();
  let flsSourceCount = 0;
  // Every principal with a file, also one whose file grants no field access, so a diff can tell
  // "granted nothing" from "not retrieved".
  const flsPrincipals = new Map<string, { kind: FlsPrincipalKind; principal: string; label?: string }>();
  const declare = (kind: FlsPrincipalKind, principal: string, label: string | null) =>
    flsPrincipals.set(`${kind}:${principal.toLowerCase()}`, { kind, principal, ...(label && label !== principal ? { label } : {}) });

  const recordPermissions = (
    nodes: unknown,
    principal: string,
    kind: FlsPrincipalKind,
    label: string | null,
    filePath: string,
  ) => {
    for (const fp of (nodes as XmlNode[] | undefined) ?? []) {
      if (!fp || typeof fp !== 'object') continue;
      const rawField = text(fp, 'field');
      if (!rawField) continue;
      const dot = rawField.indexOf('.');
      if (dot <= 0 || dot >= rawField.length - 1) continue;
      const read = bool(fp, 'readable');
      const edit = bool(fp, 'editable');
      if (!read && !edit) continue;

      const key = rawField.toLowerCase();
      let map = flsByField.get(key);
      if (!map) {
        map = new Map();
        flsByField.set(key, map);
      }
      const gKey = `${kind}:${principal.toLowerCase()}`;
      const prev = map.get(gKey);
      if (prev) {
        prev.read = prev.read || read;
        prev.edit = prev.edit || edit;
      } else {
        map.set(gKey, {
          principal,
          kind,
          ...(label && label !== principal ? { label } : {}),
          read,
          edit,
          ref: `${filePath} <fieldPermissions>`,
        });
      }
    }
  };

  const draft = (name: string): Draft => {
    let d = drafts.get(name);
    if (!d) {
      d = { apiName: name, objectNode: null, objectFile: null, fields: new Map() };
      drafts.set(name, d);
    }
    return d;
  };

  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    // The parser is lenient and would return partial data for broken XML, so validate first.
    const valid = XMLValidator.validate(file.text);
    if (valid !== true) {
      warnings.push(`Skipped ${file.path}: not valid XML (${valid.err.msg}, line ${valid.err.line}).`);
      continue;
    }
    let root: XmlNode;
    try {
      root = parser.parse(file.text) as XmlNode;
    } catch (err) {
      // The parser refuses some well-formed documents (reserved tag names, extreme nesting).
      warnings.push(`Skipped ${file.path}: could not be parsed (${(err as Error).message}).`);
      continue;
    }
    const fieldMatch = FIELD_FILE.exec(file.path);
    if (fieldMatch) {
      const node = element(root, 'CustomField');
      if (!node || typeof node !== 'object') {
        warnings.push(`Skipped ${file.path}: no <CustomField> element.`);
        continue;
      }
      const d = draft(fieldMatch[1]!);
      const field = fieldFromXml(d.apiName, node, fieldMatch[2]!);
      d.fields.set(field.apiName, field);
      continue;
    }
    const objectMatch = OBJECT_FILE.exec(file.path) ?? MDAPI_OBJECT_FILE.exec(file.path);
    if (objectMatch) {
      const node = element(root, 'CustomObject');
      if (!node || typeof node !== 'object') {
        warnings.push(`Skipped ${file.path}: no <CustomObject> element.`);
        continue;
      }
      const d = draft(objectMatch[1]!);
      d.objectNode = node;
      d.objectFile = file.path;
      for (const f of (node.fields as XmlNode[] | undefined) ?? []) {
        if (!f || typeof f !== 'object') continue;
        const name = text(f, 'fullName');
        if (!name) continue;
        d.fields.set(name, fieldFromXml(d.apiName, f, name));
      }
      const nameField = nameFieldFromXml(element(node, 'nameField'));
      if (nameField && !d.fields.has('Name')) d.fields.set('Name', nameField);
      continue;
    }
    const profileMatch = PROFILE_FILE.exec(file.path);
    if (profileMatch) {
      const node = element(root, 'Profile');
      if (!node || typeof node !== 'object') {
        warnings.push(`Skipped ${file.path}: no <Profile> element.`);
        continue;
      }
      flsSourceCount++;
      let profileName = profileMatch[1]!;
      try {
        profileName = decodeURIComponent(profileName);
      } catch {
        /* keep raw filename */
      }
      // A live org names a profile by Profile.Name; a retrieved standard profile has a short file name.
      const displayName = Object.hasOwn(STANDARD_PROFILE_NAMES, profileName) ? STANDARD_PROFILE_NAMES[profileName]! : profileName;
      declare('profile', displayName, profileName);
      recordPermissions(node.fieldPermissions, displayName, 'profile', profileName, file.path);
      continue;
    }
    const permSetMatch = PERMSET_FILE.exec(file.path);
    if (permSetMatch) {
      const node = element(root, 'PermissionSet');
      if (!node || typeof node !== 'object') {
        warnings.push(`Skipped ${file.path}: no <PermissionSet> element.`);
        continue;
      }
      flsSourceCount++;
      declare('permissionSet', permSetMatch[1]!, text(node, 'label'));
      recordPermissions(node.fieldPermissions, permSetMatch[1]!, 'permissionSet', text(node, 'label'), file.path);
    }
  }

  const objects: SObject[] = [];
  for (const d of drafts.values()) {
    const node = d.objectNode ?? undefined;
    let kind: ObjectKind = classifyByName(d.apiName);
    const customSettingsType = kind === 'custom' ? text(node, 'customSettingsType') : null;
    if (customSettingsType) kind = 'customSetting';

    const sharing = emptySharing();
    if (node && d.objectFile) {
      const internal: SharingEvidence[] = [];
      const external: SharingEvidence[] = [];
      const i = text(node, 'sharingModel');
      const e = text(node, 'externalSharingModel');
      if (i) internal.push(evidence('metadataXml', i, `${d.objectFile} <sharingModel>`));
      if (e) external.push(evidence('metadataXml', e, `${d.objectFile} <externalSharingModel>`));
      sharing.internal = reconcile(internal, `${d.objectFile} has no <sharingModel> element.`);
      sharing.external = reconcile(external, EXTERNAL_UNKNOWN_NOTE);
    } else {
      sharing.internal = {
        level: 'Unknown',
        status: 'unknown',
        evidence: [],
        note: 'The project has field files for this object but no object file, so its sharing default is not stated.',
      };
      sharing.external = { level: 'Unknown', status: 'unknown', evidence: [], note: EXTERNAL_UNKNOWN_NOTE };
    }

    const fields = [...d.fields.values()].map((field) => {
      if (field.apiName === 'Id' || field.apiName === 'Name' || field.relationshipKind === 'masterDetail') {
        return {
          ...field,
          fls: notPermissionableFls('Salesforce does not govern Id, Name or master-detail fields with Field-Level Security.'),
        };
      }
      if (field.required) {
        return {
          ...field,
          fls: notPermissionableFls('Universally required fields are always visible and editable; Salesforce does not apply Field-Level Security to them.'),
        };
      }
      if (flsSourceCount > 0) {
        const map = flsByField.get(`${d.apiName.toLowerCase()}.${field.apiName.toLowerCase()}`);
        if (!map && !field.custom) {
          // Many standard fields (Name, OwnerId, ...) are not permissionable and never appear in a
          // profile. Offline there is no way to tell those from a field nobody was granted.
          return {
            ...field,
            fls: unknownFls(null, 'No Profile or PermissionSet in the source mentions this standard field; it may not be permissionable. Load a live org to know.'),
          };
        }
        return {
          ...field,
          fls: {
            permissionable: null,
            status: 'declared' as const,
            grants: map ? [...map.values()] : [],
            note: `From the ${flsSourceCount} Profile/PermissionSet file(s) in the source; principals that were not retrieved are not counted.`,
          },
        };
      }
      return {
        ...field,
        fls: unknownFls(null, 'No Profile or PermissionSet metadata files were found in the offline source.'),
      };
    });

    objects.push({
      apiName: d.apiName,
      label: text(node, 'label'),
      kind,
      custom: isCustomKind(kind),
      namespace: namespaceOf(d.apiName),
      keyPrefix: null,
      description: text(node, 'description'),
      stub: false,
      fieldsLoaded: true,
      sharing,
      ...(customSettingsType ? { customSettingsType } : {}),
      fields,
    });
  }

  if (objects.length === 0) {
    warnings.push('No object metadata found. Expected files like objects/Account/Account.object-meta.xml or objects/Account.object.');
  }
  const standardCount = objects.filter((o) => o.kind === 'standard').length;
  if (standardCount > 0) {
    warnings.push(
      `Offline metadata lists only the fields that were retrieved. Standard fields that Salesforce does not expose as metadata ` +
        `(for example polymorphic lookups such as Task.WhoId) are absent for the ${standardCount} standard object(s); load a live org to see them.`,
    );
  }

  const model: OrgModel = {
    schemaVersion: SCHEMA_VERSION,
    source: {
      type: 'sfdx',
      label: source.label,
      capturedAt: new Date().toISOString(),
      location: source.location,
      apiVersion: null,
      synthetic: false,
    },
    objects,
    relationships: [],
    warnings,
    ...(flsPrincipals.size > 0 ? { flsPrincipals: [...flsPrincipals.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.principal.localeCompare(b.principal)) } : {}),
  };
  model.relationships = buildRelationships(model.objects, warnings);
  resolveControlledBy(model);
  return sortModel(model);
}

/** Loads object metadata from an SFDX project, a Metadata API folder, an objects folder, or a zip of any of these. */
export async function loadMetadata(location: string, label?: string): Promise<OrgModel> {
  const resolved = path.resolve(location);
  const info = await stat(resolved).catch(() => null);
  if (!info) throw new Error(`Nothing found at ${resolved}.`);
  const files = info.isDirectory() ? await walk(resolved) : await readZip(resolved);
  return modelFromMetadataFiles(files, { label: label ?? path.basename(resolved), location: resolved });
}
