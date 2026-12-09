// Read-only questions over a loaded model. Results are plain data; the CLI only formats them.
import type { ObjectCapabilities, ObjectKind, OrgModel, RecordTypeSummary, Relationship, RelationshipKind, SharingLevel, SObject } from './model.ts';
import { objectsInLayer, objectsWithTag } from './annotations.ts';

export class ModelIndex {
  model: OrgModel;
  private byName: Map<string, SObject>;
  private byLower: Map<string, SObject>;
  private outgoing = new Map<string, Relationship[]>();
  private incoming = new Map<string, Relationship[]>();

  constructor(model: OrgModel) {
    this.model = model;
    this.byName = new Map(model.objects.map((o) => [o.apiName, o]));
    this.byLower = new Map(model.objects.map((o) => [o.apiName.toLowerCase(), o]));
    for (const r of model.relationships) {
      push(this.outgoing, r.from, r);
      push(this.incoming, r.to, r);
    }
  }

  /** Finds an object by API name, ignoring case. Throws with suggestions when it is not there. */
  object(name: string): SObject {
    const found = this.byName.get(name) ?? this.byLower.get(name.toLowerCase());
    if (found) return found;
    const needle = name.toLowerCase().replace(/__c$/, '');
    const close = this.model.objects
      .filter((o) => o.apiName.toLowerCase().includes(needle) || (o.label ?? '').toLowerCase().includes(needle))
      .slice(0, 8)
      .map((o) => o.apiName);
    throw new Error(`No object named "${name}" in this model.${close.length ? ` Did you mean: ${close.join(', ')}?` : ' Run the "objects" command to see what is loaded.'}`);
  }

  out(name: string): Relationship[] {
    return this.outgoing.get(name) ?? [];
  }
  in(name: string): Relationship[] {
    return this.incoming.get(name) ?? [];
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export interface ObjectFilter {
  search?: string;
  kinds?: ObjectKind[];
  namespace?: string;
  internalSharing?: SharingLevel[];
  includeStubs?: boolean;
  layer?: string;
  tag?: string;
}

export function filterObjects(index: ModelIndex, f: ObjectFilter): SObject[] {
  const needle = f.search?.toLowerCase();
  const layerSet = f.layer ? objectsInLayer(index.model, f.layer) : null;
  const tagSet = f.tag ? objectsWithTag(index.model, f.tag) : null;
  return index.model.objects.filter((o) => {
    if (o.stub && !f.includeStubs) return false;
    if (layerSet && !layerSet.has(o.apiName)) return false;
    if (tagSet && !tagSet.has(o.apiName)) return false;
    if (f.kinds && f.kinds.length > 0 && !f.kinds.includes(o.kind)) return false;
    if (f.namespace !== undefined && (o.namespace ?? '') !== f.namespace) return false;
    if (f.internalSharing && f.internalSharing.length > 0 && !f.internalSharing.includes(o.sharing.internal.level)) return false;
    if (needle && !o.apiName.toLowerCase().includes(needle) && !(o.label ?? '').toLowerCase().includes(needle)) return false;
    return true;
  });
}

export interface ExportSelection {
  objects?: string[];
  kinds?: ObjectKind[];
  namespace?: string;
  layer?: string;
  tag?: string;
  includeStubs?: boolean;
  includeSystem?: boolean;
}

/**
 * Objects an exporter should write. System objects and stubs are left out by default, but an
 * object asked for by name is never dropped silently: a system object is included, and a stub is
 * an error unless includeStubs is set, because there is nothing to export for it.
 */
export function selectForExport(index: ModelIndex, opts: ExportSelection): SObject[] {
  const named = opts.objects && opts.objects.length > 0 ? new Map(opts.objects.map((n) => [index.object(n).apiName, index.object(n)])) : null;
  if (named && !opts.includeStubs) {
    const stubs = [...named.values()].filter((o) => o.stub).map((o) => o.apiName);
    if (stubs.length > 0) {
      throw new Error(`${stubs.join(', ')}: known only as a relationship target, so there are no fields or sharing to export. Load the object, or pass includeStubs.`);
    }
  }
  const systemWanted = opts.includeSystem || Boolean(opts.kinds?.includes('system'));
  return filterObjects(index, {
    kinds: opts.kinds,
    namespace: opts.namespace,
    includeStubs: opts.includeStubs ?? false,
    layer: opts.layer,
    tag: opts.tag,
  }).filter((o) => (named ? named.has(o.apiName) : systemWanted || o.kind !== 'system'));
}

export interface RelationshipFilter {
  direction?: 'outgoing' | 'incoming' | 'both';
  kinds?: RelationshipKind[];
  /** Drop OwnerId, CreatedById, LastModifiedById and similar links to User/Group that most objects have. */
  hideAudit?: boolean;
}

const AUDIT_FIELDS = new Set(['OwnerId', 'CreatedById', 'LastModifiedById', 'UserOrGroupId', 'SetupOwnerId']);
export const isAuditRelationship = (r: Relationship): boolean => AUDIT_FIELDS.has(r.field);

export function relationshipsOf(index: ModelIndex, objectName: string, f: RelationshipFilter = {}): { outgoing: Relationship[]; incoming: Relationship[] } {
  const name = index.object(objectName).apiName;
  const keep = (r: Relationship) => (!f.kinds || f.kinds.length === 0 || f.kinds.includes(r.kind)) && !(f.hideAudit && isAuditRelationship(r));
  const dir = f.direction ?? 'both';
  return {
    outgoing: dir === 'incoming' ? [] : index.out(name).filter(keep),
    // With both directions requested, a self-reference is listed once, under outgoing.
    incoming: dir === 'outgoing' ? [] : index.in(name).filter((r) => keep(r) && !(dir === 'both' && r.selfReference)),
  };
}

export interface Neighbourhood {
  objects: string[];
  relationships: Relationship[];
  /** True when the object cap stopped the expansion; `omitted` lists what was left out. */
  truncated: boolean;
  omitted: string[];
}

/**
 * Breadth-first expansion from the seed objects, following relationships in both directions.
 * Stops adding objects at `maxObjects` and reports what it left out instead of silently dropping it.
 */
export function neighbourhood(
  index: ModelIndex,
  seeds: string[],
  opts: { depth?: number; maxObjects?: number; hideAudit?: boolean; kinds?: RelationshipKind[] } = {},
): Neighbourhood {
  const depth = Math.max(0, Math.min(opts.depth ?? 1, 5));
  const maxObjects = Math.max(1, opts.maxObjects ?? 40);
  const keep = (r: Relationship) => !(opts.hideAudit && isAuditRelationship(r)) && (!opts.kinds || opts.kinds.length === 0 || opts.kinds.includes(r.kind));

  const selected = new Set<string>();
  const omitted = new Set<string>();
  for (const s of seeds) {
    const name = index.object(s).apiName;
    if (selected.has(name)) continue;
    if (selected.size >= maxObjects) omitted.add(name);
    else selected.add(name);
  }
  let frontier = [...selected];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const name of frontier) {
      const neighbours = [...index.out(name).filter(keep).map((r) => r.to), ...index.in(name).filter(keep).map((r) => r.from)];
      for (const n of neighbours) {
        if (selected.has(n)) continue;
        if (selected.size >= maxObjects) {
          omitted.add(n);
          continue;
        }
        selected.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  const relationships = index.model.relationships.filter((r) => selected.has(r.from) && selected.has(r.to) && keep(r));
  return { objects: [...selected].sort(), relationships, truncated: omitted.size > 0, omitted: [...omitted].sort() };
}

export interface SharingReport {
  objectsConsidered: number;
  internal: Record<string, number>;
  external: Record<string, number>;
  conflicts: Array<{ object: string; axis: 'internal' | 'external'; level: SharingLevel; note: string }>;
  /** Objects with a stated internal default but no stated external default. */
  externalNotStated: string[];
  controlledByParent: Array<{ object: string; controlledBy: string[] }>;
  /** Objects whose internal default lets every internal user edit every record. */
  publicReadWrite: string[];
}

// External objects are left out: they have no org-wide default, access is by object permission only.
const SHARED_KINDS: ObjectKind[] = ['standard', 'custom'];

export function sharingReport(index: ModelIndex): SharingReport {
  const report: SharingReport = { objectsConsidered: 0, internal: {}, external: {}, conflicts: [], externalNotStated: [], controlledByParent: [], publicReadWrite: [] };
  for (const o of index.model.objects) {
    if (o.stub || !SHARED_KINDS.includes(o.kind)) continue;
    report.objectsConsidered++;
    const { internal, external } = o.sharing;
    report.internal[internal.level] = (report.internal[internal.level] ?? 0) + 1;
    report.external[external.level] = (report.external[external.level] ?? 0) + 1;
    for (const axis of ['internal', 'external'] as const) {
      const a = o.sharing[axis];
      if (a.status === 'conflict') report.conflicts.push({ object: o.apiName, axis, level: a.level, note: a.note ?? '' });
    }
    if (internal.status !== 'unknown' && external.status === 'unknown') report.externalNotStated.push(o.apiName);
    if (internal.level === 'ControlledByParent') report.controlledByParent.push({ object: o.apiName, controlledBy: o.sharing.controlledBy });
    if (['ReadWrite', 'ReadWriteTransfer', 'FullAccess'].includes(internal.level)) report.publicReadWrite.push(o.apiName);
  }
  return report;
}

export function findFields(index: ModelIndex, query: string, limit = 50): Array<{ object: string; field: string; label: string | null; type: string }> {
  const needle = query.toLowerCase();
  const hits: Array<{ object: string; field: string; label: string | null; type: string }> = [];
  for (const o of index.model.objects) {
    for (const f of o.fields) {
      if (f.apiName.toLowerCase().includes(needle) || (f.label ?? '').toLowerCase().includes(needle)) {
        hits.push({ object: o.apiName, field: f.apiName, label: f.label, type: f.type });
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}

export interface KeyPrefixMatch {
  apiName: string;
  label: string | null;
  kind: ObjectKind;
  namespace: string | null;
  keyPrefix: string | null;
  internalSharing: SharingLevel;
  recordTypes: RecordTypeSummary[];
  capabilities: ObjectCapabilities | null;
}

export function lookupKeyPrefix(
  index: ModelIndex,
  input: string,
): {
  input: string;
  prefix: string;
  isRecordId: boolean;
  caseInsensitiveFallback: boolean;
  matches: KeyPrefixMatch[];
} {
  const trimmed = input.trim();
  if (!/^(?:[A-Za-z0-9]{3}|[A-Za-z0-9]{15}|[A-Za-z0-9]{18})$/.test(trimmed)) {
    throw new Error(
      `Invalid key prefix or Record ID "${input}". Expected a 3-character prefix (e.g. "001") or a 15/18-character Salesforce ID.`,
    );
  }
  const prefix = trimmed.slice(0, 3);
  const isRecordId = trimmed.length >= 15;
  const toRow = (o: SObject): KeyPrefixMatch => ({
    apiName: o.apiName,
    label: o.label,
    kind: o.kind,
    namespace: o.namespace,
    keyPrefix: o.keyPrefix,
    internalSharing: o.sharing.internal.level,
    recordTypes: o.recordTypes ?? [],
    capabilities: o.capabilities ?? null,
  });

  const exact = index.model.objects.filter((o) => o.keyPrefix === prefix).map(toRow);
  if (exact.length > 0) {
    return { input: trimmed, prefix, isRecordId, caseInsensitiveFallback: false, matches: exact };
  }
  const lower = prefix.toLowerCase();
  const fallback = index.model.objects.filter((o) => o.keyPrefix?.toLowerCase() === lower).map(toRow);
  return {
    input: trimmed,
    prefix,
    isRecordId,
    caseInsensitiveFallback: fallback.length > 0,
    matches: fallback,
  };
}
