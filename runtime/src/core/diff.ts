// pgModeler-inspired structural and sharing diff between two loaded OrgModels (supports partial diff filters).
import type { Field, FlsPrincipalKind, ObjectKind, Relationship, SharingLevel, SObject } from './model.ts';
import type { ModelIndex } from './query.ts';

export interface DiffOptions {
  objects?: string[];
  kinds?: ObjectKind[];
  namespace?: string;
  includeStubs?: boolean;
  includeSystem?: boolean;
  ignoreAuditFields?: boolean;
  ignoreLabelsAndDescriptions?: boolean;
  includeSharing?: boolean;
  includeFls?: boolean;
}

export interface FieldPropertyChange {
  property: string;
  from: unknown;
  to: unknown;
}

export interface FieldModification {
  field: string;
  changes: FieldPropertyChange[];
}

export interface SharingChange {
  axis: 'internal' | 'external';
  from: SharingLevel;
  to: SharingLevel;
  widened: boolean;
}

export type FlsAccessLevel = 'none' | 'read' | 'edit';

export interface FlsChange {
  field: string;
  principal: string;
  kind: FlsPrincipalKind;
  from: FlsAccessLevel;
  to: FlsAccessLevel;
  escalated: boolean;
}

export interface ObjectModification {
  apiName: string;
  metadataChanges: Array<{ property: string; from: unknown; to: unknown }>;
  sharingChanges: SharingChange[];
  flsChanges: FlsChange[];
  fieldsAdded: string[];
  fieldsRemoved: string[];
  fieldsModified: FieldModification[];
}

export interface RelationshipModification {
  key: string;
  from: string;
  field: string;
  to: string;
  changes: Array<{ property: string; from: unknown; to: unknown }>;
}

export interface DiffRisk {
  severity: 'high' | 'medium' | 'low';
  kind: 'breaking' | 'security' | 'data_loss';
  object: string;
  field?: string;
  message: string;
}

export interface ModelDiff {
  base: { label: string; type: string; capturedAt: string };
  target: { label: string; type: string; capturedAt: string };
  summary: {
    objectsAdded: number;
    objectsRemoved: number;
    objectsModified: number;
    fieldsAdded: number;
    fieldsRemoved: number;
    fieldsModified: number;
    relationshipsAdded: number;
    relationshipsRemoved: number;
    relationshipsModified: number;
    sharingChanges: number;
    widenedSharing: number;
    flsChanges: number;
    escalatedFls: number;
    highRisks: number;
  };
  objectsAdded: Array<{ apiName: string; kind: ObjectKind; fieldCount: number; internalSharing: SharingLevel }>;
  objectsRemoved: Array<{ apiName: string; kind: ObjectKind; fieldCount: number; internalSharing: SharingLevel }>;
  objectsModified: ObjectModification[];
  relationshipsAdded: Array<{ from: string; field: string; to: string; kind: string }>;
  relationshipsRemoved: Array<{ from: string; field: string; to: string; kind: string }>;
  relationshipsModified: RelationshipModification[];
  /** Objects present on both sides that could not be compared field by field, with the reason. */
  notComparable: Array<{ apiName: string; reason: string }>;
  /**
   * Standard and system fields (Id, Name, OwnerId, CreatedDate, ...) present on one side only, where the
   * other side is offline metadata, which never states them. They are not reported as added or removed.
   */
  fieldsNotCompared: Array<{ apiName: string; fields: string[]; reason: string }>;
  risks: DiffRisk[];
}

const AUDIT_FIELDS = new Set([
  'OwnerId',
  'CreatedById',
  'LastModifiedById',
  'CreatedDate',
  'LastModifiedDate',
  'SystemModstamp',
  'IsDeleted',
]);

const SHARING_RANK: Partial<Record<SharingLevel, number>> = {
  Private: 1,
  HideDetails: 1,
  HideDetailsInsert: 2,
  ShowDetails: 2,
  ShowDetailsInsert: 3,
  Read: 3,
  ReadSelect: 3,
  ReadWrite: 4,
  AllowEdits: 4,
  ReadWriteTransfer: 5,
  FullAccess: 6,
};

const BROAD_WRITE = new Set<SharingLevel>(['ReadWrite', 'ReadWriteTransfer', 'FullAccess']);
const CONTROLLED = new Set<SharingLevel>([
  'ControlledByParent',
  'ControlledByCampaign',
  'ControlledByLeadOrContact',
]);

function isSharingWidened(from: SharingLevel, to: SharingLevel): boolean {
  if (from === to || to === 'Unknown') return false;
  const rFrom = SHARING_RANK[from];
  const rTo = SHARING_RANK[to];
  if (rFrom !== undefined && rTo !== undefined) {
    return rTo > rFrom;
  }
  if (CONTROLLED.has(from) && BROAD_WRITE.has(to)) return true;
  if (from === 'Unknown' && BROAD_WRITE.has(to)) return true;
  return false;
}

// Arrays here are sets (referenceTo targets): order carries no meaning.
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const sortedB = [...b].sort();
    return [...a].sort().every((v, i) => v === sortedB[i]);
  }
  return false;
}

// The same field is typed differently per source: describe says "reference", "string", "double";
// metadata XML says "Lookup", "Text", "Number". Both are mapped to one vocabulary before comparing,
// so an SFDX-vs-org diff does not report every field as a type change.
const CANONICAL_TYPE: Record<string, string> = {
  lookup: 'reference',
  masterdetail: 'reference',
  hierarchy: 'reference',
  externallookup: 'reference',
  indirectlookup: 'reference',
  metadatarelationship: 'reference',
  text: 'string',
  autonumber: 'string',
  textarea: 'textarea',
  longtextarea: 'textarea',
  html: 'textarea',
  number: 'number',
  double: 'number',
  int: 'number',
  long: 'number',
  checkbox: 'boolean',
  multiselectpicklist: 'multipicklist',
  encryptedtext: 'encryptedstring',
};
// A roll-up summary or formula is stored in metadata under its own type name, while describe
// reports the type of the result. Neither side can be checked against the other.
const OPAQUE_TYPES = new Set(['summary', 'unknown']);

export function canonicalFieldType(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return Object.hasOwn(CANONICAL_TYPE, lower) ? CANONICAL_TYPE[lower]! : lower;
}

function sameFieldType(a: string, b: string): boolean {
  const ca = canonicalFieldType(a);
  const cb = canonicalFieldType(b);
  return ca === cb || OPAQUE_TYPES.has(ca) || OPAQUE_TYPES.has(cb);
}

function filterModelObjects(index: ModelIndex, opts: DiffOptions, wantedLower: Set<string> | null): Map<string, SObject> {
  const map = new Map<string, SObject>();
  for (const o of index.model.objects) {
    if (!opts.includeStubs && o.stub) continue;
    if (!opts.includeSystem && o.kind === 'system') continue;
    if (wantedLower && !wantedLower.has(o.apiName.toLowerCase())) continue;
    if (opts.kinds && opts.kinds.length > 0 && !opts.kinds.includes(o.kind)) continue;
    if (opts.namespace !== undefined && (o.namespace ?? '') !== opts.namespace) continue;
    // Keyed case-insensitively, as Salesforce API names are; the object keeps its own spelling.
    map.set(o.apiName.toLowerCase(), o);
  }
  return map;
}

const SIZE_PROPS = new Set<keyof Field>(['length', 'precision', 'scale']);

function compareFields(
  baseField: Field,
  targetField: Field,
  ignoreLabelsAndDescriptions: boolean,
  sourcesSameShape = true,
): FieldPropertyChange[] {
  const props: Array<keyof Field> = [
    'type',
    'length',
    'precision',
    'scale',
    'required',
    'unique',
    'externalId',
    'calculated',
    'referenceTo',
    'relationshipKind',
    'cascadeDelete',
  ];
  if (!ignoreLabelsAndDescriptions) {
    props.push('label', 'description');
  }
  const changes: FieldPropertyChange[] = [];
  for (const prop of props) {
    if (prop === 'type' && sameFieldType(baseField.type, targetField.type)) continue;
    // Metadata XML states a size only where the admin chose one, while describe reports one for
    // every field (18 for a lookup, 255 for a picklist). A size one side does not state is not a change.
    if (SIZE_PROPS.has(prop) && (baseField[prop] == null || targetField[prop] == null)) continue;
    if (!sourcesSameShape && LABEL_PROPS.has(prop) && (baseField[prop] == null || targetField[prop] == null)) continue;
    if (!sameValue(baseField[prop], targetField[prop])) {
      changes.push({ property: prop, from: baseField[prop], to: targetField[prop] });
    }
  }
  // Compared only when both sides list values: a field backed by a global value set has none in its
  // own metadata file, which does not mean the values were removed.
  const baseValues = (baseField.picklistValues ?? []).map((v) => v.value);
  const targetValues = (targetField.picklistValues ?? []).map((v) => v.value);
  if (baseValues.length > 0 && targetValues.length > 0 && !sameValue(baseValues, targetValues)) {
    changes.push({ property: 'picklistValues', from: baseValues, to: targetValues });
  }
  return changes;
}

/**
 * Offline metadata (an SFDX project, a Metadata API folder, or a snapshot of one) states only custom
 * fields, a custom object's Name (from <nameField>) and the standard fields that were retrieved; Id,
 * OwnerId, the audit fields and a standard object's Name are never in it. Describe-based sources (a
 * live org, the demo) list every field.
 */
const isMetadataSource = (type: string): boolean => type === 'sfdx';

/**
 * Label and description are compared as stated by each side. Metadata XML leaves out a standard
 * object's or field's label, and describe has no object description and gives help text as the field
 * description, so between sources of different shape a value only one side states is not a change.
 */
function sameShape(a: string, b: string): boolean {
  return isMetadataSource(a) === isMetadataSource(b);
}

const LABEL_PROPS = new Set<keyof Field>(['label', 'description']);

function relationshipKey(r: Relationship): string {
  return `${r.from}.${r.field}->${r.to}`;
}

const FLS_LEVEL_RANK: Record<FlsAccessLevel, number> = { none: 0, read: 1, edit: 2 };

function flsGrantMap(field: Field): Map<string, { principal: string; kind: FlsPrincipalKind; level: FlsAccessLevel }> {
  const map = new Map<string, { principal: string; kind: FlsPrincipalKind; level: FlsAccessLevel }>();
  for (const g of field.fls?.grants ?? []) {
    const level: FlsAccessLevel = g.edit ? 'edit' : g.read ? 'read' : 'none';
    if (level === 'none') continue;
    map.set(`${g.kind}:${g.principal.toLowerCase()}`, { principal: g.principal, kind: g.kind, level });
  }
  return map;
}

/**
 * The profiles and permission sets that offline metadata has files for. FLS of any other principal
 * was not retrieved, so its absence there is not a revoked grant.
 */
function declaredPrincipals(index: ModelIndex): Set<string> {
  const out = new Set<string>();
  // Models read by this version list every principal file, also one that grants no field access.
  // A snapshot written before that only has the grants themselves.
  if (Array.isArray(index.model.flsPrincipals)) {
    for (const p of index.model.flsPrincipals) out.add(`${p.kind}:${p.principal.toLowerCase()}`);
    return out;
  }
  for (const o of index.model.objects) {
    for (const f of o.fields) {
      for (const g of f.fls?.grants ?? []) out.add(`${g.kind}:${g.principal.toLowerCase()}`);
    }
  }
  return out;
}

export function diffModels(base: ModelIndex, target: ModelIndex, opts: DiffOptions = {}): ModelDiff {
  const ignoreAudit = opts.ignoreAuditFields ?? false;
  const ignoreMeta = opts.ignoreLabelsAndDescriptions ?? false;
  const includeSharing = opts.includeSharing ?? true;
  const includeFls = opts.includeFls ?? true;
  const baseIsMetadata = isMetadataSource(base.model.source.type);
  const targetIsMetadata = isMetadataSource(target.model.source.type);
  const sourcesSameShape = sameShape(base.model.source.type, target.model.source.type);
  // Only a describe-based side lists every principal, so only against one can a principal the
  // metadata side has no file for mean "not retrieved". Between two offline sources a profile or
  // permission set file that only one side has was added or deleted, and its grants are compared.
  const basePrincipals = baseIsMetadata && !targetIsMetadata ? declaredPrincipals(base) : null;
  const targetPrincipals = targetIsMetadata && !baseIsMetadata ? declaredPrincipals(target) : null;
  const fieldsNotCompared: ModelDiff['fieldsNotCompared'] = [];
  // `object.field` (object lower-cased) of the fields above, so their relationships are left out too.
  const notStatedKeys = new Set<string>();

  const wantedLower =
    opts.objects && opts.objects.length > 0 ? new Set(opts.objects.map((o) => o.toLowerCase())) : null;

  const baseRaw = new Map(base.model.objects.map((o) => [o.apiName.toLowerCase(), o]));
  const targetRaw = new Map(target.model.objects.map((o) => [o.apiName.toLowerCase(), o]));
  if (wantedLower) {
    const unknown = (opts.objects ?? []).filter((n) => !baseRaw.has(n.toLowerCase()) && !targetRaw.has(n.toLowerCase()));
    if (unknown.length > 0) {
      throw new Error(`No object named ${unknown.map((n) => `"${n}"`).join(', ')} in either model. Run the "objects" command to see what is loaded.`);
    }
  }

  const baseObjects = filterModelObjects(base, opts, wantedLower);
  const targetObjects = filterModelObjects(target, opts, wantedLower);

  // An object can pass the filters on one side only: it is a stub there (known only as a lookup
  // target), or its kind differs between the models. Neither means it was added or removed.
  const notComparable: ModelDiff['notComparable'] = [];
  const skipped = new Set<string>();
  const pairAcross = (mine: Map<string, SObject>, theirs: Map<string, SObject>, theirRaw: Map<string, SObject>, theirSide: string) => {
    for (const name of [...mine.keys()]) {
      if (theirs.has(name)) continue;
      const other = theirRaw.get(name);
      if (!other) continue;
      if (other.stub && !opts.includeStubs) {
        notComparable.push({ apiName: mine.get(name)!.apiName, reason: `Only referenced, not loaded, in the ${theirSide} model.` });
        skipped.add(name);
        mine.delete(name);
      } else if (!other.stub && (opts.includeSystem || other.kind !== 'system')) {
        theirs.set(name, other);
      }
    }
  };
  pairAcross(baseObjects, targetObjects, targetRaw, 'target');
  pairAcross(targetObjects, baseObjects, baseRaw, 'base');

  const allObjectNames = [...new Set([...baseObjects.keys(), ...targetObjects.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );

  const objectsAdded: ModelDiff['objectsAdded'] = [];
  const objectsRemoved: ModelDiff['objectsRemoved'] = [];
  const objectsModified: ObjectModification[] = [];
  const risks: DiffRisk[] = [];

  let fieldsAddedCount = 0;
  let fieldsRemovedCount = 0;
  let fieldsModifiedCount = 0;
  let sharingChangesCount = 0;
  let widenedSharingCount = 0;
  let flsChangesCount = 0;
  let escalatedFlsCount = 0;

  for (const key of allObjectNames) {
    const bObj = baseObjects.get(key);
    const tObj = targetObjects.get(key);

    if (!bObj && tObj) {
      objectsAdded.push({
        apiName: tObj.apiName,
        kind: tObj.kind,
        fieldCount: tObj.fields.length,
        internalSharing: tObj.sharing.internal.level,
      });
      if (tObj.kind === 'custom' && BROAD_WRITE.has(tObj.sharing.internal.level)) {
        risks.push({
          severity: 'medium',
          kind: 'security',
          object: tObj.apiName,
          message: `New custom object ${tObj.apiName} defaults to permissive internal sharing (${tObj.sharing.internal.level}).`,
        });
      }
      continue;
    }

    if (bObj && !tObj) {
      objectsRemoved.push({
        apiName: bObj.apiName,
        kind: bObj.kind,
        fieldCount: bObj.fields.length,
        internalSharing: bObj.sharing.internal.level,
      });
      risks.push({
        severity: 'high',
        kind: 'breaking',
        object: bObj.apiName,
        message: `Object ${bObj.apiName} was removed; queries, metadata references, and records on this object break.`,
      });
      continue;
    }

    if (!bObj || !tObj) continue;
    const name = tObj.apiName;

    const metadataChanges: ObjectModification['metadataChanges'] = [];
    if (bObj.kind !== tObj.kind) metadataChanges.push({ property: 'kind', from: bObj.kind, to: tObj.kind });
    if (!ignoreMeta) {
      const oneSided = (a: unknown, b: unknown) => !sourcesSameShape && (a == null || b == null);
      if (bObj.label !== tObj.label && !oneSided(bObj.label, tObj.label)) {
        metadataChanges.push({ property: 'label', from: bObj.label, to: tObj.label });
      }
      if (bObj.description !== tObj.description && !oneSided(bObj.description, tObj.description)) {
        metadataChanges.push({ property: 'description', from: bObj.description, to: tObj.description });
      }
    }

    const sharingChanges: SharingChange[] = [];
    if (includeSharing) {
      for (const axis of ['internal', 'external'] as const) {
        const fromLevel = bObj.sharing[axis].level;
        const toLevel = tObj.sharing[axis].level;
        if (fromLevel !== toLevel) {
          const widened = isSharingWidened(fromLevel, toLevel);
          sharingChanges.push({ axis, from: fromLevel, to: toLevel, widened });
          sharingChangesCount++;
          if (widened) {
            widenedSharingCount++;
            risks.push({
              severity: BROAD_WRITE.has(toLevel) ? 'high' : 'medium',
              kind: 'security',
              object: name,
              message: `${name} ${axis} sharing widened from ${fromLevel} to ${toLevel}.`,
            });
          }
        }
      }
    }

    // A failed describe leaves an object without fields; that is not the same as its fields being removed.
    const fieldsComparable = (bObj.stub || bObj.fieldsLoaded) && (tObj.stub || tObj.fieldsLoaded);
    if (!fieldsComparable) {
      notComparable.push({
        apiName: name,
        reason: `Fields were not read in the ${bObj.fieldsLoaded ? 'target' : 'base'} model; only kind, label and sharing were compared.`,
      });
      skipped.add(key);
    }
    const bFields = new Map(
      (fieldsComparable ? bObj.fields : []).filter((f) => !(ignoreAudit && AUDIT_FIELDS.has(f.apiName))).map((f) => [f.apiName, f]),
    );
    const tFields = new Map(
      (fieldsComparable ? tObj.fields : []).filter((f) => !(ignoreAudit && AUDIT_FIELDS.has(f.apiName))).map((f) => [f.apiName, f]),
    );
    const allFields = [...new Set([...bFields.keys(), ...tFields.keys()])].sort((a, b) => a.localeCompare(b));

    const fieldsAdded: string[] = [];
    const fieldsRemoved: string[] = [];
    const fieldsModified: FieldModification[] = [];
    const flsChanges: FlsChange[] = [];
    const notStated: string[] = [];

    for (const fName of allFields) {
      const bf = bFields.get(fName);
      const tf = tFields.get(fName);
      const onlyField = bf && !tf ? bf : !bf && tf ? tf : null;
      if (onlyField && !onlyField.custom && (bf ? targetIsMetadata : baseIsMetadata)) {
        notStated.push(fName);
        notStatedKeys.add(`${key}.${fName}`);
        continue;
      }
      if (!bf && tf) {
        fieldsAdded.push(fName);
        fieldsAddedCount++;
        if (tf.required && !tf.calculated) {
          risks.push({
            severity: 'medium',
            kind: 'breaking',
            object: name,
            field: fName,
            message: `New required field ${name}.${fName} may reject existing DML inserts without a default value.`,
          });
        }
      } else if (bf && !tf) {
        fieldsRemoved.push(fName);
        fieldsRemovedCount++;
        risks.push({
          severity: 'high',
          kind: 'breaking',
          object: name,
          field: fName,
          message: `Field ${name}.${fName} was removed (breaking schema/query change and potential data loss).`,
        });
      } else if (bf && tf) {
        const changes = compareFields(bf, tf, ignoreMeta, sourcesSameShape);
        if (changes.length > 0) {
          fieldsModified.push({ field: fName, changes });
          fieldsModifiedCount++;
          for (const c of changes) {
            if (c.property === 'type') {
              risks.push({
                severity: 'high',
                kind: 'data_loss',
                object: name,
                field: fName,
                message: `Field ${name}.${fName} changed type from ${String(c.from)} to ${String(c.to)}.`,
              });
            } else if (c.property === 'length' && typeof c.from === 'number' && typeof c.to === 'number' && c.to < c.from) {
              risks.push({
                severity: 'high',
                kind: 'data_loss',
                object: name,
                field: fName,
                message: `Field ${name}.${fName} length shrunk from ${c.from} to ${c.to}.`,
              });
            } else if (c.property === 'precision' && typeof c.from === 'number' && typeof c.to === 'number' && c.to < c.from) {
              risks.push({
                severity: 'high',
                kind: 'data_loss',
                object: name,
                field: fName,
                message: `Field ${name}.${fName} precision shrunk from ${c.from} to ${c.to}.`,
              });
            } else if (c.property === 'picklistValues' && Array.isArray(c.from) && Array.isArray(c.to)) {
              const kept = new Set(c.to as string[]);
              const removed = (c.from as string[]).filter((v) => !kept.has(v));
              if (removed.length > 0) {
                risks.push({
                  severity: 'medium',
                  kind: 'breaking',
                  object: name,
                  field: fName,
                  message: `Picklist ${name}.${fName} lost ${removed.length} value(s): ${removed.slice(0, 10).join(', ')}${removed.length > 10 ? ', ...' : ''}. Existing records keep them, but new writes with these values are rejected on a restricted picklist.`,
                });
              }
            } else if (c.property === 'required' && c.from === false && c.to === true) {
              risks.push({
                severity: 'medium',
                kind: 'breaking',
                object: name,
                field: fName,
                message: `Field ${name}.${fName} became required.`,
              });
            } else if (c.property === 'relationshipKind' || c.property === 'referenceTo') {
              risks.push({
                severity: 'high',
                kind: 'breaking',
                object: name,
                field: fName,
                message: `Relationship definition changed on ${name}.${fName} (${c.property}).`,
              });
            }
          }
        }
        if (includeFls && bf.fls?.status === 'declared' && tf.fls?.status === 'declared') {
          const bMap = flsGrantMap(bf);
          const tMap = flsGrantMap(tf);
          const keys = [...new Set([...bMap.keys(), ...tMap.keys()])].sort((a, b) => a.localeCompare(b));
          for (const key of keys) {
            if ((basePrincipals && !basePrincipals.has(key)) || (targetPrincipals && !targetPrincipals.has(key))) continue;
            const bg = bMap.get(key);
            const tg = tMap.get(key);
            const fromLevel: FlsAccessLevel = bg?.level ?? 'none';
            const toLevel: FlsAccessLevel = tg?.level ?? 'none';
            if (fromLevel !== toLevel) {
              const principal = tg?.principal ?? bg!.principal;
              const kind = tg?.kind ?? bg!.kind;
              const escalated = FLS_LEVEL_RANK[toLevel] > FLS_LEVEL_RANK[fromLevel];
              flsChanges.push({ field: fName, principal, kind, from: fromLevel, to: toLevel, escalated });
              flsChangesCount++;
              if (escalated) {
                escalatedFlsCount++;
                risks.push({
                  severity: toLevel === 'edit' ? 'high' : 'medium',
                  kind: 'security',
                  object: name,
                  field: fName,
                  message: `FLS escalated on ${name}.${fName} for ${kind} "${principal}": ${fromLevel} -> ${toLevel}.`,
                });
              }
            }
          }
        }
      }
    }

    if (notStated.length > 0) {
      // With metadata on both sides, the list can hold fields missing from either side.
      const metadataSide = baseIsMetadata && targetIsMetadata ? "one side's" : targetIsMetadata ? 'the target' : 'the base';
      fieldsNotCompared.push({
        apiName: name,
        fields: notStated,
        reason: `Standard or system fields that ${metadataSide} metadata does not state; offline metadata never lists Id, OwnerId or the audit fields, nor the Name field of a standard object, and has only the standard fields that were retrieved.`,
      });
    }

    if (
      metadataChanges.length > 0 ||
      sharingChanges.length > 0 ||
      flsChanges.length > 0 ||
      fieldsAdded.length > 0 ||
      fieldsRemoved.length > 0 ||
      fieldsModified.length > 0
    ) {
      objectsModified.push({
        apiName: name,
        metadataChanges,
        sharingChanges,
        flsChanges,
        fieldsAdded,
        fieldsRemoved,
        fieldsModified,
      });
    }
  }

  // Relationships scoped to the compared objects on each side.
  const bRels = new Map(
    base.model.relationships
      .filter((r) => baseObjects.has(r.from.toLowerCase()) && !skipped.has(r.from.toLowerCase()) && !(ignoreAudit && AUDIT_FIELDS.has(r.field)))
      .filter((r) => !notStatedKeys.has(`${r.from.toLowerCase()}.${r.field}`))
      .map((r) => [relationshipKey(r), r]),
  );
  const tRels = new Map(
    target.model.relationships
      .filter((r) => targetObjects.has(r.from.toLowerCase()) && !skipped.has(r.from.toLowerCase()) && !(ignoreAudit && AUDIT_FIELDS.has(r.field)))
      .filter((r) => !notStatedKeys.has(`${r.from.toLowerCase()}.${r.field}`))
      .map((r) => [relationshipKey(r), r]),
  );
  const allRelKeys = [...new Set([...bRels.keys(), ...tRels.keys()])].sort((a, b) => a.localeCompare(b));

  const relationshipsAdded: ModelDiff['relationshipsAdded'] = [];
  const relationshipsRemoved: ModelDiff['relationshipsRemoved'] = [];
  const relationshipsModified: RelationshipModification[] = [];

  for (const key of allRelKeys) {
    const br = bRels.get(key);
    const tr = tRels.get(key);
    if (!br && tr) {
      relationshipsAdded.push({ from: tr.from, field: tr.field, to: tr.to, kind: tr.kind });
    } else if (br && !tr) {
      relationshipsRemoved.push({ from: br.from, field: br.field, to: br.to, kind: br.kind });
    } else if (br && tr) {
      const changes: RelationshipModification['changes'] = [];
      for (const prop of ['kind', 'required', 'cascadeDelete', 'polymorphic', 'childRelationshipName'] as const) {
        if (br[prop] !== tr[prop]) {
          changes.push({ property: prop, from: br[prop], to: tr[prop] });
        }
      }
      if (changes.length > 0) {
        relationshipsModified.push({ key, from: tr.from, field: tr.field, to: tr.to, changes });
      }
    }
  }

  const sevRank: Record<DiffRisk['severity'], number> = { high: 0, medium: 1, low: 2 };
  risks.sort(
    (a, b) =>
      sevRank[a.severity] - sevRank[b.severity] ||
      a.object.localeCompare(b.object) ||
      (a.field ?? '').localeCompare(b.field ?? ''),
  );

  return {
    base: {
      label: base.model.source.label,
      type: base.model.source.type,
      capturedAt: base.model.source.capturedAt,
    },
    target: {
      label: target.model.source.label,
      type: target.model.source.type,
      capturedAt: target.model.source.capturedAt,
    },
    summary: {
      objectsAdded: objectsAdded.length,
      objectsRemoved: objectsRemoved.length,
      objectsModified: objectsModified.length,
      fieldsAdded: fieldsAddedCount,
      fieldsRemoved: fieldsRemovedCount,
      fieldsModified: fieldsModifiedCount,
      relationshipsAdded: relationshipsAdded.length,
      relationshipsRemoved: relationshipsRemoved.length,
      relationshipsModified: relationshipsModified.length,
      sharingChanges: sharingChangesCount,
      widenedSharing: widenedSharingCount,
      flsChanges: flsChangesCount,
      escalatedFls: escalatedFlsCount,
      highRisks: risks.filter((r) => r.severity === 'high').length,
    },
    objectsAdded,
    objectsRemoved,
    objectsModified,
    relationshipsAdded,
    relationshipsRemoved,
    relationshipsModified,
    notComparable: notComparable.sort((a, b) => a.apiName.localeCompare(b.apiName)),
    fieldsNotCompared,
    risks,
  };
}

export function formatDiffMarkdown(diff: ModelDiff): string {
  const lines: string[] = [
    `# Model Diff: ${diff.base.label} (${diff.base.type}) -> ${diff.target.label} (${diff.target.type})`,
    '',
    '## Summary',
    '',
    '| Metric | Count |',
    '| --- | ---: |',
    `| Objects added | ${diff.summary.objectsAdded} |`,
    `| Objects removed | ${diff.summary.objectsRemoved} |`,
    `| Objects modified | ${diff.summary.objectsModified} |`,
    `| Fields added | ${diff.summary.fieldsAdded} |`,
    `| Fields removed | ${diff.summary.fieldsRemoved} |`,
    `| Fields modified | ${diff.summary.fieldsModified} |`,
    `| Relationships added | ${diff.summary.relationshipsAdded} |`,
    `| Relationships removed | ${diff.summary.relationshipsRemoved} |`,
    `| Relationships modified | ${diff.summary.relationshipsModified} |`,
    `| Sharing changes (widened) | ${diff.summary.sharingChanges} (${diff.summary.widenedSharing}) |`,
    `| FLS changes (escalated) | ${diff.summary.flsChanges} (${diff.summary.escalatedFls}) |`,
    `| High-severity risks | ${diff.summary.highRisks} |`,
  ];

  if (diff.risks.length > 0) {
    lines.push('', '## Risks', '');
    for (const r of diff.risks) {
      lines.push(`- **[${r.severity.toUpperCase()} / ${r.kind}]** \`${r.object}${r.field ? `.${r.field}` : ''}\`: ${r.message}`);
    }
  }

  if (diff.objectsAdded.length > 0) {
    lines.push('', '## Objects Added', '');
    for (const o of diff.objectsAdded) {
      lines.push(`- \`${o.apiName}\` (${o.kind}, ${o.fieldCount} fields, OWD ${o.internalSharing})`);
    }
  }

  if (diff.objectsRemoved.length > 0) {
    lines.push('', '## Objects Removed', '');
    for (const o of diff.objectsRemoved) {
      lines.push(`- \`${o.apiName}\` (${o.kind}, ${o.fieldCount} fields, OWD ${o.internalSharing})`);
    }
  }

  if (diff.objectsModified.length > 0) {
    lines.push('', '## Objects Modified', '');
    for (const m of diff.objectsModified) {
      lines.push(`### ${m.apiName}`);
      for (const s of m.sharingChanges) {
        lines.push(`- Sharing (${s.axis}): \`${s.from}\` -> \`${s.to}\`${s.widened ? ' **(widened)**' : ''}`);
      }
      for (const mc of m.metadataChanges) {
        lines.push(`- Metadata \`${mc.property}\`: \`${String(mc.from)}\` -> \`${String(mc.to)}\``);
      }
      if (m.fieldsAdded.length > 0) lines.push(`- Fields added: ${m.fieldsAdded.map((f) => `\`${f}\``).join(', ')}`);
      if (m.fieldsRemoved.length > 0) lines.push(`- Fields removed: ${m.fieldsRemoved.map((f) => `\`${f}\``).join(', ')}`);
      for (const fm of m.fieldsModified) {
        const desc = fm.changes.map((c) => `${c.property}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`).join('; ');
        lines.push(`- Field \`${fm.field}\`: ${desc}`);
      }
      for (const fc of m.flsChanges) {
        lines.push(`- FLS \`${fc.field}\` (${fc.kind} "${fc.principal}"): \`${fc.from}\` -> \`${fc.to}\`${fc.escalated ? ' **(escalated)**' : ''}`);
      }
      lines.push('');
    }
  }

  if (diff.relationshipsAdded.length > 0) {
    lines.push('', '## Relationships Added', '');
    for (const r of diff.relationshipsAdded) lines.push(`- \`${r.from}.${r.field}\` -> \`${r.to}\` (${r.kind})`);
  }
  if (diff.relationshipsRemoved.length > 0) {
    lines.push('', '## Relationships Removed', '');
    for (const r of diff.relationshipsRemoved) lines.push(`- \`${r.from}.${r.field}\` -> \`${r.to}\` (${r.kind})`);
  }
  if (diff.relationshipsModified.length > 0) {
    lines.push('', '## Relationships Modified', '');
    for (const r of diff.relationshipsModified) {
      const desc = r.changes.map((c) => `${c.property}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`).join('; ');
      lines.push(`- \`${r.from}.${r.field}\` -> \`${r.to}\`: ${desc}`);
    }
  }
  if (diff.notComparable.length > 0) {
    lines.push('', '## Not Compared', '');
    for (const n of diff.notComparable) lines.push(`- \`${n.apiName}\`: ${n.reason}`);
  }
  if (diff.fieldsNotCompared.length > 0) {
    lines.push('', '## Fields Not Compared', '');
    lines.push('Standard and system fields on one side only, where the other side is offline metadata that does not state them:', '');
    for (const n of diff.fieldsNotCompared) lines.push(`- \`${n.apiName}\`: ${n.fields.map((f) => `\`${f}\``).join(', ')}`);
  }

  return lines.join('\n').trimEnd() + '\n';
}
