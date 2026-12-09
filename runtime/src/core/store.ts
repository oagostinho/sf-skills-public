// JSON snapshots on disk. A snapshot is the canonical model only: it holds no credentials, because
// the model never contains any.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { STANDARD_PROFILE_NAMES } from './ingest/metadata.ts';
import type { FlsPrincipalKind, ModelSource, ObjectKind, OrgModel, RelationshipKind, SharingLevel } from './model.ts';
import { SCHEMA_VERSION } from './model.ts';

// A snapshot is a file anyone can hand to the tool, and these values are written into generated SQL,
// XML, Markdown and Mermaid. They are checked against the closed vocabularies of the model here, so
// an edited file cannot carry markup or statements through them.
const OBJECT_KINDS: ReadonlySet<string> = new Set(['standard', 'custom', 'customSetting', 'customMetadata', 'platformEvent', 'externalObject', 'bigObject', 'system'] satisfies ObjectKind[]);
const RELATIONSHIP_KINDS: ReadonlySet<string> = new Set(['lookup', 'masterDetail', 'hierarchy', 'externalLookup', 'indirectLookup'] satisfies RelationshipKind[]);
const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(['profile', 'permissionSet', 'permissionSetGroup'] satisfies FlsPrincipalKind[]);
const SHARING_LEVELS: ReadonlySet<string> = new Set([
  'Private', 'Read', 'ReadWrite', 'ReadWriteTransfer', 'FullAccess', 'ReadSelect', 'ControlledByParent', 'ControlledByCampaign',
  'ControlledByLeadOrContact', 'HideDetails', 'HideDetailsInsert', 'ShowDetails', 'ShowDetailsInsert', 'AllowEdits', 'Unknown',
] satisfies SharingLevel[]);
const sizeOk = (v: unknown): boolean => v === null || v === undefined || (typeof v === 'number' && Number.isInteger(v) && v >= 0);

const SOURCE_TYPES: ReadonlySet<string> = new Set(['sfdx', 'live', 'demo'] satisfies ModelSource['type'][]);

/**
 * The origin of a snapshot whose stored type does not say it. Earlier builds saved a reloaded snapshot
 * with type "snapshot", and a diff needs to know whether a model is offline metadata (which states only
 * some standard fields and some principals) or describe-based. Describe always lists Id; metadata never does.
 */
function inferSourceType(model: OrgModel): ModelSource['type'] {
  if (model.source.synthetic === true) return 'demo';
  const described = model.objects.some((o) => !o.stub && o.fieldsLoaded !== false && o.fields.some((f) => f.apiName === 'Id'));
  return described ? 'live' : 'sfdx';
}

/**
 * Earlier builds named a retrieved standard profile by its file name ("Admin") and wrote no
 * flsPrincipals. Name it as the org and current offline loads do ("System Administrator", with the file
 * name as its label), so a diff against a current load pairs the two.
 */
function migrateStandardProfileNames(model: OrgModel): void {
  for (const o of model.objects) {
    for (const f of o.fields) {
      for (const g of f.fls?.grants ?? []) {
        if (g.kind !== 'profile' || g.label || !Object.hasOwn(STANDARD_PROFILE_NAMES, g.principal)) continue;
        g.label = g.principal;
        g.principal = STANDARD_PROFILE_NAMES[g.principal]!;
      }
    }
  }
}

export async function saveSnapshot(model: OrgModel, file: string): Promise<string> {
  const target = path.resolve(file);
  // Where a model was last reloaded from is a local path that means nothing to whoever gets the file.
  const { loadedFrom: _loadedFrom, ...source } = model.source;
  await writeFile(target, JSON.stringify({ ...model, source }), { mode: 0o600 });
  return target;
}

export async function loadSnapshot(file: string): Promise<OrgModel> {
  const target = path.resolve(file);
  let parsed: OrgModel;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8')) as OrgModel;
  } catch (err) {
    throw new Error(`Could not read a snapshot from ${target}: ${(err as Error).message}`);
  }
  if (
    parsed?.schemaVersion !== SCHEMA_VERSION ||
    !Array.isArray(parsed.objects) ||
    !Array.isArray(parsed.relationships) ||
    !Array.isArray(parsed.warnings) ||
    typeof parsed.source?.label !== 'string'
  ) {
    throw new Error(`${target} is not a snapshot written by this tool (expected schemaVersion ${SCHEMA_VERSION}).`);
  }
  const axisOk = (a: unknown): boolean =>
    typeof a === 'object' && a !== null && typeof (a as { level?: unknown }).level === 'string' && Array.isArray((a as { evidence?: unknown }).evidence);
  const badObject = parsed.objects.findIndex(
    (o) =>
      typeof o !== 'object' ||
      o === null ||
      typeof o.apiName !== 'string' ||
      !Array.isArray(o.fields) ||
      o.fields.some((f) => typeof f !== 'object' || f === null || typeof f.apiName !== 'string' || !Array.isArray(f.referenceTo)) ||
      !axisOk(o.sharing?.internal) ||
      !axisOk(o.sharing?.external) ||
      !Array.isArray(o.sharing?.controlledBy),
  );
  if (badObject !== -1) {
    throw new Error(`${target} is not a usable snapshot: objects[${badObject}] is missing its name, fields or sharing.`);
  }
  if (parsed.relationships.some((r) => typeof r !== 'object' || r === null || typeof r.from !== 'string' || typeof r.to !== 'string' || typeof r.field !== 'string')) {
    throw new Error(`${target} is not a usable snapshot: a relationship is missing from, to or field.`);
  }
  const invalid = (what: string): never => {
    throw new Error(`${target} is not a usable snapshot: ${what}.`);
  };
  for (const o of parsed.objects) {
    if (!OBJECT_KINDS.has(o.kind)) invalid(`${o.apiName} has an unknown object kind`);
    if (!SHARING_LEVELS.has(o.sharing.internal.level) || !SHARING_LEVELS.has(o.sharing.external.level)) invalid(`${o.apiName} has an unknown sharing level`);
    for (const f of o.fields) {
      if (typeof f.type !== 'string') invalid(`${o.apiName}.${f.apiName} has no type`);
      if (!sizeOk(f.length) || !sizeOk(f.precision) || !sizeOk(f.scale)) invalid(`${o.apiName}.${f.apiName} has a length, precision or scale that is not a whole number`);
      if (f.relationshipKind != null && !RELATIONSHIP_KINDS.has(f.relationshipKind)) invalid(`${o.apiName}.${f.apiName} has an unknown relationship kind`);
      if (f.picklistValues !== undefined && (!Array.isArray(f.picklistValues) || f.picklistValues.some((v) => typeof v?.value !== 'string'))) invalid(`${o.apiName}.${f.apiName} has invalid picklist values`);
      if (f.fls !== undefined && (typeof f.fls !== 'object' || f.fls === null || !Array.isArray(f.fls.grants) || f.fls.grants.some((g) => typeof g?.principal !== 'string' || !PRINCIPAL_KINDS.has(g.kind)))) {
        invalid(`${o.apiName}.${f.apiName} has invalid field-level security`);
      }
    }
  }
  if (parsed.relationships.some((r) => !RELATIONSHIP_KINDS.has(r.kind))) invalid('a relationship has an unknown kind');
  if (
    parsed.flsPrincipals !== undefined &&
    (!Array.isArray(parsed.flsPrincipals) ||
      parsed.flsPrincipals.some((p) => typeof p?.principal !== 'string' || !PRINCIPAL_KINDS.has(p.kind) || (p.label !== undefined && typeof p.label !== 'string')))
  ) {
    invalid('flsPrincipals lists an invalid principal');
  }
  if (parsed.annotations !== undefined) {
    const ann = parsed.annotations;
    if (
      typeof ann !== 'object' ||
      ann === null ||
      !Array.isArray(ann.layers) ||
      !Array.isArray(ann.tags) ||
      !Array.isArray(ann.notes)
    ) {
      throw new Error(`${target} has invalid annotations metadata in snapshot.`);
    }
  }
  // Keep where the data originally came from (an SFDX project, an instance URL, the demo) and record
  // separately which file it was reloaded from. Any other type ("snapshot" from an earlier build, or an
  // edited value) is replaced by the origin the content shows.
  const { type, location } = parsed.source;
  parsed.source = {
    ...parsed.source,
    type: SOURCE_TYPES.has(type) ? type : inferSourceType(parsed),
    location: typeof location === 'string' ? location : null,
    loadedFrom: target,
  };
  if (parsed.source.type === 'sfdx' && parsed.flsPrincipals === undefined) migrateStandardProfileNames(parsed);
  return parsed;
}
