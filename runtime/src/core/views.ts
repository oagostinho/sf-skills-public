// Presentation helpers shared by the CLI commands: they turn the canonical model into the compact
// JSON shapes the skills document. Pure functions over a ModelIndex; nothing here touches disk or network.
import type { ObjectKind, OrgModel, Relationship, RelationshipKind, SharingAxis, SharingLevel, SObject } from './model.ts';
import { summarizeFieldFls } from './fls.ts';
import { toMermaid } from './mermaid.ts';
import type { ModelIndex } from './query.ts';
import { filterObjects, findFields, neighbourhood, relationshipsOf } from './query.ts';

export const axisOut = (a: SharingAxis) => ({ level: a.level, status: a.status, ...(a.note ? { note: a.note } : {}), evidence: a.evidence });

export const objectRow = (o: SObject) => ({
  apiName: o.apiName,
  label: o.label,
  kind: o.kind,
  namespace: o.namespace,
  fields: o.fieldsLoaded ? o.fields.length : null,
  internalSharing: o.sharing.internal.level,
  externalSharing: o.sharing.external.level,
  ...(o.sharing.internal.status === 'conflict' || o.sharing.external.status === 'conflict' ? { sharingConflict: true } : {}),
  ...(o.stub ? { stub: true } : {}),
});

export const edgeOut = (r: Relationship) => ({
  child: r.from,
  field: r.field,
  parent: r.to,
  kind: r.kind,
  ...(r.polymorphic ? { polymorphic: true } : {}),
  ...(r.selfReference ? { selfReference: true } : {}),
  required: r.required,
  cascadeDelete: r.cascadeDelete,
  ...(r.childRelationshipName ? { childRelationshipName: r.childRelationshipName } : {}),
});

export function summaryView(id: string, model: OrgModel) {
  const real = model.objects.filter((o) => !o.stub);
  const byKind: Record<string, number> = {};
  for (const o of real) byKind[o.kind] = (byKind[o.kind] ?? 0) + 1;
  return {
    model: id,
    source: model.source,
    objects: real.length,
    stubObjects: model.objects.length - real.length,
    objectsByKind: byKind,
    fields: real.reduce((n, o) => n + o.fields.length, 0),
    relationships: model.relationships.length,
    warnings: model.warnings,
  };
}

export interface ListObjectsArgs {
  search?: string;
  kinds?: ObjectKind[];
  namespace?: string;
  internalSharing?: SharingLevel[];
  layer?: string;
  tag?: string;
  includeStubs?: boolean;
  limit?: number;
  offset?: number;
}

export function listObjectsView(index: ModelIndex, a: ListObjectsArgs) {
  const all = filterObjects(index, {
    search: a.search,
    kinds: a.kinds,
    namespace: a.namespace,
    internalSharing: a.internalSharing,
    layer: a.layer,
    tag: a.tag,
    includeStubs: a.includeStubs,
  });
  const offset = a.offset ?? 0;
  const page = all.slice(offset, offset + (a.limit ?? 100));
  return { total: all.length, returned: page.length, offset, truncated: offset + page.length < all.length, objects: page.map(objectRow) };
}

export interface DescribeObjectArgs {
  object: string;
  fields?: 'all' | 'relationships' | 'custom' | 'none';
  fieldSearch?: string;
  includeFlsGrants?: boolean;
  includePicklistValues?: boolean;
}

export function describeObjectView(index: ModelIndex, a: DescribeObjectArgs) {
  const o = index.object(a.object);
  const needle = a.fieldSearch?.toLowerCase();
  const mode = a.fields ?? 'all';
  const showPicklists = a.includePicklistValues ?? true;
  const fields = o.fields.filter(
    (f) =>
      mode !== 'none' &&
      (mode !== 'relationships' || f.referenceTo.length > 0) &&
      (mode !== 'custom' || f.custom) &&
      (!needle || f.apiName.toLowerCase().includes(needle) || (f.label ?? '').toLowerCase().includes(needle)),
  );
  return {
    apiName: o.apiName,
    label: o.label,
    kind: o.kind,
    namespace: o.namespace,
    keyPrefix: o.keyPrefix,
    description: o.description,
    ...(o.stub ? { stub: true, note: 'Known only as a relationship target; its fields and sharing were not in the source.' } : {}),
    ...(!o.stub && !o.fieldsLoaded ? { note: 'The fields of this object could not be read; see the model warnings.' } : {}),
    sharing: { internal: axisOut(o.sharing.internal), external: axisOut(o.sharing.external), controlledBy: o.sharing.controlledBy },
    ...(o.recordTypes && o.recordTypes.length > 0 ? { recordTypes: o.recordTypes } : {}),
    ...(o.capabilities ? { capabilities: o.capabilities } : {}),
    relationshipCounts: { toParents: index.out(o.apiName).length, fromChildren: index.in(o.apiName).length },
    fieldCount: o.fields.length,
    fields: fields.map((f) => {
      const flsSummary = summarizeFieldFls(f);
      const pickValues = showPicklists && f.picklistValues && f.picklistValues.length > 0 ? f.picklistValues : null;
      return {
        apiName: f.apiName,
        label: f.label,
        type: f.type,
        ...(f.length ? { length: f.length } : {}),
        ...(f.precision ? { precision: f.precision, scale: f.scale } : {}),
        ...(f.required ? { required: true } : {}),
        ...(f.unique ? { unique: true } : {}),
        ...(f.externalId ? { externalId: true } : {}),
        ...(f.calculated ? { calculated: true } : {}),
        ...(f.compoundFieldName ? { compoundFieldName: f.compoundFieldName } : {}),
        ...(f.securityClassification ? { securityClassification: f.securityClassification } : {}),
        ...(f.complianceGroup && f.complianceGroup.length > 0 ? { complianceGroup: f.complianceGroup } : {}),
        ...(pickValues
          ? {
              picklistValues: pickValues.slice(0, 50),
              ...(pickValues.length > 50 ? { picklistValuesTruncated: true, totalPicklistValues: pickValues.length } : {}),
            }
          : {}),
        ...(f.fls
          ? {
              fls: {
                ...flsSummary,
                ...(a.includeFlsGrants ? { grants: f.fls.grants } : {}),
              },
            }
          : {}),
        ...(f.referenceTo.length
          ? {
              referenceTo: f.referenceTo,
              relationshipKind: f.relationshipKind,
              relationshipName: f.relationshipName,
              ...(f.childRelationshipName ? { childRelationshipName: f.childRelationshipName } : {}),
              cascadeDelete: f.cascadeDelete,
            }
          : {}),
        ...(f.description ? { description: f.description } : {}),
      };
    }),
  };
}

export interface RelationshipsArgs {
  object: string;
  direction?: 'outgoing' | 'incoming' | 'both';
  kinds?: RelationshipKind[];
  hideAudit?: boolean;
  limit?: number;
}

export function relationshipsView(index: ModelIndex, a: RelationshipsArgs) {
  const r = relationshipsOf(index, a.object, { direction: a.direction, kinds: a.kinds, hideAudit: a.hideAudit });
  const limit = a.limit ?? 200;
  return {
    object: index.object(a.object).apiName,
    outgoing: { total: r.outgoing.length, truncated: r.outgoing.length > limit, relationships: r.outgoing.slice(0, limit).map(edgeOut) },
    incoming: { total: r.incoming.length, truncated: r.incoming.length > limit, relationships: r.incoming.slice(0, limit).map(edgeOut) },
  };
}

export function sharingView(index: ModelIndex, objects: string[]) {
  return objects.map((name) => {
    const o = index.object(name);
    return { object: o.apiName, kind: o.kind, internal: axisOut(o.sharing.internal), external: axisOut(o.sharing.external), controlledBy: o.sharing.controlledBy };
  });
}

export function findFieldsView(index: ModelIndex, query: string, limitArg?: number) {
  const limit = limitArg ?? 50;
  const hits = findFields(index, query, limit + 1);
  return { truncated: hits.length > limit, fields: hits.slice(0, limit) };
}

export interface DiagramArgs {
  objects?: string[];
  layer?: string;
  tag?: string;
  depth?: number;
  maxObjects?: number;
  fields?: 'none' | 'keys' | 'all';
  kinds?: RelationshipKind[];
  hideAudit?: boolean;
}

/** Start objects for a diagram or SVG: the named objects plus every object in the layer or tag. */
export function resolveDiagramSeeds(index: ModelIndex, a: { objects?: string[]; layer?: string; tag?: string }): string[] {
  const seeds = new Set<string>(a.objects ?? []);
  if (a.layer || a.tag) {
    for (const o of filterObjects(index, { layer: a.layer, tag: a.tag, includeStubs: true })) {
      seeds.add(o.apiName);
    }
  }
  if (seeds.size === 0) {
    throw new Error('Provide at least one matching object via --objects, --layer, or --tag.');
  }
  return [...seeds];
}

export function diagramView(index: ModelIndex, a: DiagramArgs): string {
  const seeds = resolveDiagramSeeds(index, a);
  const n = neighbourhood(index, seeds, { depth: a.depth, maxObjects: a.maxObjects, kinds: a.kinds, hideAudit: a.hideAudit ?? true });
  const mermaid = toMermaid(index, n.objects, n.relationships, { fields: a.fields });
  const note = n.truncated ? `\n\nLeft out because of the ${a.maxObjects ?? 40}-object cap (${n.omitted.length}): ${n.omitted.join(', ')}` : '';
  return `${n.objects.length} objects, ${n.relationships.length} relationships.${note}\n\n\`\`\`mermaid\n${mermaid}\n\`\`\``;
}
