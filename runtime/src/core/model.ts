// Canonical data model. Every ingestion source (SFDX/Metadata API files, a live org, the demo org)
// is normalised into this shape, and every tool and exporter reads only this shape.

export const SCHEMA_VERSION = 1;

export type SharingLevel =
  | 'Private'
  | 'Read'
  | 'ReadWrite'
  | 'ReadWriteTransfer'
  | 'FullAccess'
  | 'ReadSelect'
  | 'ControlledByParent'
  | 'ControlledByCampaign'
  | 'ControlledByLeadOrContact'
  | 'HideDetails'
  | 'HideDetailsInsert'
  | 'ShowDetails'
  | 'ShowDetailsInsert'
  | 'AllowEdits'
  | 'Unknown';

export type SharingEvidenceSource = 'metadataXml' | 'entityDefinition' | 'organization';

/** One observed statement about a sharing default, with where it was read from. */
export interface SharingEvidence {
  source: SharingEvidenceSource;
  /** The value exactly as the source gave it, e.g. "None", "Edit", "ControlledByParent". */
  raw: string;
  level: SharingLevel;
  /** File path, or the query and field the value came from. */
  ref: string;
}

/**
 * - declared: one source, or several that agree.
 * - conflict: sources disagree; `level` is the one this tool trusts more, `note` says why.
 * - unknown: no source stated a value. Never inferred from the other axis.
 */
export type SharingStatus = 'declared' | 'conflict' | 'unknown';

export interface SharingAxis {
  level: SharingLevel;
  status: SharingStatus;
  evidence: SharingEvidence[];
  note?: string;
}

export interface ObjectSharing {
  internal: SharingAxis;
  external: SharingAxis;
  /** For ControlledByParent: the objects whose sharing this one inherits, when they can be determined. */
  controlledBy: string[];
}

export type ObjectKind =
  | 'standard'
  | 'custom'
  | 'customSetting'
  | 'customMetadata'
  | 'platformEvent'
  | 'externalObject'
  | 'bigObject'
  | 'system';

export type RelationshipKind = 'lookup' | 'masterDetail' | 'hierarchy' | 'externalLookup' | 'indirectLookup';

export type FlsPrincipalKind = 'profile' | 'permissionSet' | 'permissionSetGroup';

export interface FlsGrant {
  principal: string;
  kind: FlsPrincipalKind;
  label?: string | null;
  principalType?: string | null;
  read: boolean;
  edit: boolean;
  ref: string;
}

export type FlsStatus = 'declared' | 'notPermissionable' | 'unknown';

export interface FieldSecurity {
  permissionable: boolean | null;
  status: FlsStatus;
  grants: FlsGrant[];
  inheritedFrom?: string;
  note?: string;
}

export interface PicklistValue {
  value: string;
  label: string | null;
  active: boolean;
  defaultValue: boolean;
}

export interface RecordTypeSummary {
  developerName: string;
  name: string;
  recordTypeId: string | null;
  active: boolean;
  defaultRecordTypeMapping: boolean;
  master: boolean;
}

export interface ObjectCapabilities {
  queryable: boolean;
  createable: boolean;
  updateable: boolean;
  deletable: boolean;
  searchable: boolean;
  triggerable: boolean;
  feedEnabled: boolean;
}

export interface Field {
  apiName: string;
  label: string | null;
  /** Salesforce type as reported by the source (describe: "reference", "string"; metadata: "Lookup", "Text"). */
  type: string;
  custom: boolean;
  required: boolean;
  unique: boolean;
  externalId: boolean;
  calculated: boolean;
  length: number | null;
  precision: number | null;
  scale: number | null;
  description: string | null;
  /** Target objects. More than one means a polymorphic lookup. Empty for non-relationship fields. */
  referenceTo: string[];
  /** Name used to traverse from this object to the parent, e.g. `Project__r` or `Account`. */
  relationshipName: string | null;
  /** Name of the related list / subquery on the parent, e.g. `Milestones__r`, when the source states it. */
  childRelationshipName: string | null;
  relationshipKind: RelationshipKind | null;
  /** Deleting the parent deletes this record. */
  cascadeDelete: boolean;
  /** Parent compound field name (e.g. `BillingAddress` for `BillingStreet`). */
  compoundFieldName?: string | null;
  securityClassification?: string | null;
  complianceGroup?: string[];
  picklistValues?: PicklistValue[];
  fls?: FieldSecurity;
}

export interface SObject {
  apiName: string;
  label: string | null;
  kind: ObjectKind;
  custom: boolean;
  namespace: string | null;
  keyPrefix: string | null;
  description: string | null;
  /**
   * True when the object is only known because something refers to it (for example a lookup target
   * that is not part of an offline project). Its fields and sharing were not read.
   */
  stub: boolean;
  /** False when the source did not include the object's fields (for example a failed describe). */
  fieldsLoaded: boolean;
  sharing: ObjectSharing;
  recordTypes?: RecordTypeSummary[];
  capabilities?: ObjectCapabilities;
  /** "Hierarchy" or "List" for a custom setting, when the source states it (metadata XML does; describe does not). */
  customSettingsType?: string;
  fields: Field[];
}

/** One edge per (child field, parent object). A polymorphic field yields several edges. */
export interface Relationship {
  from: string;
  field: string;
  to: string;
  kind: RelationshipKind;
  polymorphic: boolean;
  selfReference: boolean;
  required: boolean;
  cascadeDelete: boolean;
  relationshipName: string | null;
  /** Name of the related list / subquery on the parent, when known. */
  childRelationshipName: string | null;
}

export interface ModelSource {
  /** Where the data came from. A reloaded snapshot keeps its origin (see loadSnapshot); "snapshot" from older files is replaced on load. */
  type: 'sfdx' | 'live' | 'demo';
  label: string;
  capturedAt: string;
  /** Directory, zip path or instance URL. Never contains credentials. */
  location: string | null;
  apiVersion: string | null;
  /** True for the bundled demo org: the data is invented. */
  synthetic: boolean;
  /** The snapshot file the model was reloaded from, when it was. Not written into snapshots. */
  loadedFrom?: string;
}

export interface ModelLayer {
  name: string;
  description?: string;
  color?: string;
  objects: string[];
}

export interface ModelTag {
  name: string;
  color: string;
  description?: string;
  objects: string[];
}

export interface ModelNote {
  id: string;
  title?: string;
  body: string;
  targetObject?: string;
  layer?: string;
  createdAt: string;
}

export interface ModelAnnotations {
  layers: ModelLayer[];
  tags: ModelTag[];
  notes: ModelNote[];
}

export interface OrgModel {
  schemaVersion: number;
  source: ModelSource;
  objects: SObject[];
  relationships: Relationship[];
  /** Things the reader should know: skipped files, failed describes, unresolved targets, conflicts. */
  warnings: string[];
  /** Optional pgModeler-style layers, tags, and notes. */
  annotations?: ModelAnnotations;
  /**
   * Offline metadata only: every profile and permission set the source has a file for, also those that
   * grant no field access. FLS of any other principal was not retrieved. `label` is the file name of a
   * standard profile, or a permission set's label, when it differs from `principal`.
   */
  flsPrincipals?: Array<{ kind: FlsPrincipalKind; principal: string; label?: string }>;
}

export function unknownAxis(note?: string): SharingAxis {
  return { level: 'Unknown', status: 'unknown', evidence: [], ...(note ? { note } : {}) };
}

export function unknownFls(permissionable: boolean | null, note?: string): FieldSecurity {
  return { permissionable, status: 'unknown', grants: [], ...(note ? { note } : {}) };
}

export function notPermissionableFls(note?: string): FieldSecurity {
  return { permissionable: false, status: 'notPermissionable', grants: [], ...(note ? { note } : {}) };
}

export function emptySharing(): ObjectSharing {
  return { internal: unknownAxis(), external: unknownAxis(), controlledBy: [] };
}

const SYSTEM_SUFFIXES = ['__Share', '__History', '__Feed', '__Tag', '__ChangeEvent', '__VoteStat', '__ViewStat', '__DataCategorySelection'];
const STANDARD_SYSTEM_SUFFIXES = ['Share', 'History', 'Feed', 'ChangeEvent', 'Tag'];

/** Classifies an object from its API name. Custom settings cannot be told from the name alone. */
export function classifyByName(apiName: string): ObjectKind {
  if (SYSTEM_SUFFIXES.some((s) => apiName.endsWith(s))) return 'system';
  if (apiName.endsWith('__mdt')) return 'customMetadata';
  if (apiName.endsWith('__e')) return 'platformEvent';
  if (apiName.endsWith('__x')) return 'externalObject';
  if (apiName.endsWith('__b')) return 'bigObject';
  if (apiName.endsWith('__c')) return 'custom';
  if (!apiName.includes('__') && STANDARD_SYSTEM_SUFFIXES.some((s) => apiName.length > s.length && apiName.endsWith(s))) {
    return 'system';
  }
  return 'standard';
}

/** Everything that is not a standard or system object was created in the org or by a package. */
export const isCustomKind = (kind: ObjectKind): boolean => kind !== 'standard' && kind !== 'system';

/** `ns__Thing__c` -> `ns`. Unmanaged and standard names return null. */
export function namespaceOf(apiName: string): string | null {
  const parts = apiName.split('__');
  if (parts.length >= 3 && parts[0]) return parts[0];
  return null;
}

/** Builds the edge list from the fields of every object, creating stubs for targets that are absent. */
export function buildRelationships(objects: SObject[], warnings: string[]): Relationship[] {
  // API names are case-insensitive in Salesforce, so `account` in a hand-edited <referenceTo> is Account.
  const byName = new Map(objects.map((o) => [o.apiName.toLowerCase(), o]));
  const missing = new Set<string>();
  const edges: Relationship[] = [];
  const resolve = (target: string): SObject => {
    const key = target.toLowerCase();
    let found = byName.get(key);
    if (!found) {
      missing.add(target);
      found = {
        apiName: target,
        label: null,
        kind: classifyByName(target),
        custom: isCustomKind(classifyByName(target)),
        namespace: namespaceOf(target),
        keyPrefix: null,
        description: null,
        stub: true,
        fieldsLoaded: false,
        sharing: emptySharing(),
        fields: [],
      };
      byName.set(key, found);
      objects.push(found);
    }
    return found;
  };
  for (const obj of [...objects]) {
    for (const f of obj.fields) {
      if (f.referenceTo.length === 0) continue;
      // Rewrite the targets to the spelling of the object they resolve to.
      f.referenceTo = [...new Set(f.referenceTo.map((t) => resolve(t).apiName))];
      for (const target of f.referenceTo) {
        edges.push({
          from: obj.apiName,
          field: f.apiName,
          to: target,
          kind: f.relationshipKind ?? 'lookup',
          polymorphic: f.referenceTo.length > 1,
          selfReference: target === obj.apiName,
          required: f.required,
          cascadeDelete: f.cascadeDelete,
          relationshipName: f.relationshipName,
          childRelationshipName: f.childRelationshipName,
        });
      }
    }
  }
  if (missing.size > 0) {
    const names = [...missing].sort();
    warnings.push(
      `${names.length} relationship target(s) are not in the source and appear as stubs without fields or sharing: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ', …' : ''}`,
    );
  }
  return edges;
}

/** Fills `sharing.controlledBy` for objects whose internal default is ControlledByParent. */
export function resolveControlledBy(model: OrgModel): void {
  // Standard objects whose parent link is not a master-detail field in describe or metadata.
  const KNOWN_PARENTS: Record<string, string[]> = {
    Contact: ['Account'],
    Asset: ['Account'],
    Order: ['Account'],
    OrderItem: ['Order'],
    OpportunityLineItem: ['Opportunity'],
    PricebookEntry: ['Pricebook2'],
    Quote: ['Opportunity'],
    QuoteLineItem: ['Quote'],
  };
  for (const obj of model.objects) {
    if (obj.sharing.internal.level !== 'ControlledByParent') continue;
    const masters = model.relationships
      .filter((r) => r.from === obj.apiName && r.kind === 'masterDetail')
      .map((r) => r.to);
    const parents = masters.length > 0 ? masters : (KNOWN_PARENTS[obj.apiName] ?? []);
    obj.sharing.controlledBy = [...new Set(parents)];
  }
}

export function sortModel(model: OrgModel): OrgModel {
  model.objects.sort((a, b) => a.apiName.localeCompare(b.apiName));
  for (const o of model.objects) {
    o.fields.sort((a, b) => a.apiName.localeCompare(b.apiName));
    for (const f of o.fields) {
      f.fls?.grants.sort((a, b) => a.kind.localeCompare(b.kind) || a.principal.localeCompare(b.principal));
    }
  }
  model.relationships.sort(
    (a, b) => a.from.localeCompare(b.from) || a.field.localeCompare(b.field) || a.to.localeCompare(b.to),
  );
  return model;
}
