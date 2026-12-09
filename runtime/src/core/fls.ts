// Field-Level Security (FLS) queries, summaries, and org-wide FLS audit reporting.
import type { Field, FlsGrant, FlsPrincipalKind, FlsStatus, ObjectKind } from './model.ts';
import type { ModelIndex } from './query.ts';

export interface FieldFlsSummary {
  status: FlsStatus;
  permissionable: boolean | null;
  readCount: number;
  editCount: number;
  profileCount: number;
  permissionSetCount: number;
  permissionSetGroupCount: number;
  inheritedFrom?: string;
  note?: string;
}

export function summarizeFieldFls(field: Field): FieldFlsSummary {
  const fls = field.fls;
  if (!fls) {
    return {
      status: 'unknown',
      permissionable: null,
      readCount: 0,
      editCount: 0,
      profileCount: 0,
      permissionSetCount: 0,
      permissionSetGroupCount: 0,
    };
  }
  let readCount = 0;
  let editCount = 0;
  let profileCount = 0;
  let permissionSetCount = 0;
  let permissionSetGroupCount = 0;
  for (const g of fls.grants) {
    if (g.read) readCount++;
    if (g.edit) editCount++;
    if (g.kind === 'profile') profileCount++;
    else if (g.kind === 'permissionSet') permissionSetCount++;
    else permissionSetGroupCount++;
  }
  return {
    status: fls.status,
    permissionable: fls.permissionable,
    readCount,
    editCount,
    profileCount,
    permissionSetCount,
    permissionSetGroupCount,
    ...(fls.inheritedFrom ? { inheritedFrom: fls.inheritedFrom } : {}),
    ...(fls.note ? { note: fls.note } : {}),
  };
}

export interface FieldSecurityQueryOptions {
  object: string;
  fields?: string[];
  principal?: string;
  principalKind?: FlsPrincipalKind;
  access?: 'any' | 'read' | 'edit' | 'none';
  includeNotPermissionable?: boolean;
}

export interface FieldSecurityRow {
  apiName: string;
  label: string | null;
  type: string;
  custom: boolean;
  required: boolean;
  compoundFieldName: string | null;
  securityClassification: string | null;
  complianceGroup: string[];
  fls: FieldFlsSummary & { grants: FlsGrant[] };
}

export interface FieldSecurityResult {
  object: string;
  totalFields: number;
  returnedFields: number;
  fields: FieldSecurityRow[];
  /** Present when the principal filter matched no profile or permission set. */
  warnings?: string[];
}

export const principalKey = (g: { kind: FlsPrincipalKind; principal: string }): string => `${g.kind}:${g.principal.toLowerCase()}`;

/**
 * Resolves a --principal filter to the profiles / permission sets it names, across the whole model.
 * An exact (case-insensitive) match on the name or label wins; only when there is none does a
 * substring match apply, so "Sales" does not also pick up "Sales Manager".
 */
export function resolveFlsPrincipals(index: ModelIndex, principal: string, principalKind?: FlsPrincipalKind) {
  const needle = principal.trim().toLowerCase();
  const exact = new Map<string, string>();
  const partial = new Map<string, string>();
  const consider = (p: { kind: FlsPrincipalKind; principal: string; label?: string | null }) => {
    if (principalKind && p.kind !== principalKind) return;
    const name = p.principal.toLowerCase();
    const label = (p.label ?? '').toLowerCase();
    if (name === needle || label === needle) exact.set(principalKey(p), p.principal);
    else if (name.includes(needle) || label.includes(needle)) partial.set(principalKey(p), p.principal);
  };
  // Offline metadata also lists the profiles and permission sets whose files grant no field access.
  for (const p of index.model.flsPrincipals ?? []) consider(p);
  for (const o of index.model.objects) {
    for (const f of o.fields) {
      for (const g of f.fls?.grants ?? []) consider(g);
    }
  }
  return { matches: exact.size > 0 ? exact : partial, exact: exact.size > 0 };
}

function grantMatches(g: FlsGrant, principals: ReadonlyMap<string, string> | null, principalKind?: FlsPrincipalKind): boolean {
  if (principalKind && g.kind !== principalKind) return false;
  return principals === null || principals.has(principalKey(g));
}

/** A filter that names nobody would otherwise read as "nobody can access anything". */
function noPrincipalWarning(raw: string | undefined, principals: ReadonlyMap<string, string> | null): string[] {
  if (principals === null || principals.size > 0) return [];
  return [`No profile or permission set in the loaded FLS matches "${raw?.trim()}", so no grant is shown. This is not evidence that the fields are inaccessible; check the name against the unfiltered report.`];
}

export function getFieldSecurity(index: ModelIndex, opts: FieldSecurityQueryOptions): FieldSecurityResult {
  const o = index.object(opts.object);
  const wantedFields = opts.fields && opts.fields.length > 0 ? new Set(opts.fields.map((f) => f.toLowerCase())) : null;
  const principals = opts.principal?.trim() ? resolveFlsPrincipals(index, opts.principal, opts.principalKind).matches : null;
  const warnings = noPrincipalWarning(opts.principal, principals);
  const includeNotPerm = opts.includeNotPermissionable ?? true;
  const access = opts.access ?? 'any';

  const rows: FieldSecurityRow[] = [];
  for (const f of o.fields) {
    if (wantedFields && !wantedFields.has(f.apiName.toLowerCase())) continue;
    const status: FlsStatus = f.fls?.status ?? 'unknown';
    if (!includeNotPerm && status === 'notPermissionable') continue;

    const matchingGrants = (f.fls?.grants ?? []).filter((g) => grantMatches(g, principals, opts.principalKind));
    const hasRead = matchingGrants.some((g) => g.read);
    const hasEdit = matchingGrants.some((g) => g.edit);

    if (access === 'read' && !hasRead) continue;
    if (access === 'edit' && !hasEdit) continue;
    if (access === 'none') {
      // A principal filter that names nobody proves nothing about access, so no field is listed.
      if (warnings.length > 0 || status !== 'declared' || matchingGrants.length > 0) continue;
    }

    const baseSummary = summarizeFieldFls(f);
    let readCount = 0;
    let editCount = 0;
    let profileCount = 0;
    let permissionSetCount = 0;
    let permissionSetGroupCount = 0;
    for (const g of matchingGrants) {
      if (g.read) readCount++;
      if (g.edit) editCount++;
      if (g.kind === 'profile') profileCount++;
      else if (g.kind === 'permissionSet') permissionSetCount++;
      else permissionSetGroupCount++;
    }

    rows.push({
      apiName: f.apiName,
      label: f.label,
      type: f.type,
      custom: f.custom,
      required: f.required,
      compoundFieldName: f.compoundFieldName ?? null,
      securityClassification: f.securityClassification ?? null,
      complianceGroup: f.complianceGroup ?? [],
      fls: {
        ...baseSummary,
        readCount,
        editCount,
        profileCount,
        permissionSetCount,
        permissionSetGroupCount,
        grants: matchingGrants,
      },
    });
  }

  return {
    object: o.apiName,
    totalFields: o.fields.length,
    returnedFields: rows.length,
    fields: rows,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface FlsReportOptions {
  objects?: string[];
  kinds?: ObjectKind[];
  principal?: string;
  principalKind?: FlsPrincipalKind;
  includeSystem?: boolean;
}

export interface FlsPrincipalTally {
  principal: string;
  kind: FlsPrincipalKind;
  label: string | null;
  readableFields: number;
  editableFields: number;
}

export interface FlsReport {
  objectsConsidered: number;
  fieldsConsidered: number;
  declaredFlsFields: number;
  notPermissionableFields: number;
  unknownFlsFields: number;
  principals: FlsPrincipalTally[];
  inaccessibleFields: Array<{ object: string; field: string; custom: boolean; type: string }>;
  editWithoutReadAnomalies: Array<{ object: string; field: string; principal: string; kind: FlsPrincipalKind; ref: string }>;
  broadlyEditableCustomFields: Array<{ object: string; field: string; editableProfiles: number; totalProfiles: number }>;
  classifiedFields: Array<{
    object: string;
    field: string;
    securityClassification: string | null;
    complianceGroup: string[];
    readCount: number;
    editCount: number;
  }>;
  /** Present when the principal filter matched no profile or permission set. */
  warnings?: string[];
  /** Present when a principal or principal-kind filter scopes the counts and lists. */
  notes?: string[];
}

export function flsReport(index: ModelIndex, opts: FlsReportOptions = {}): FlsReport {
  const includeSystem = opts.includeSystem ?? false;
  const wantedObjects = opts.objects && opts.objects.length > 0 ? new Set(opts.objects.map((n) => index.object(n).apiName)) : null;
  const principalFilter = opts.principal?.trim() ? resolveFlsPrincipals(index, opts.principal, opts.principalKind).matches : null;
  const warnings = noPrincipalWarning(opts.principal, principalFilter);

  let objectsConsidered = 0;
  let fieldsConsidered = 0;
  let declaredFlsFields = 0;
  let notPermissionableFields = 0;
  let unknownFlsFields = 0;

  const principalMap = new Map<string, FlsPrincipalTally>();
  const allProfiles = new Set<string>();
  const inaccessibleFields: FlsReport['inaccessibleFields'] = [];
  const editWithoutReadAnomalies: FlsReport['editWithoutReadAnomalies'] = [];
  const customEditProfileCounts: Array<{ object: string; field: string; editableProfiles: number }> = [];
  const classifiedFields: FlsReport['classifiedFields'] = [];

  for (const o of index.model.objects) {
    if (o.stub) continue;
    if (!includeSystem && o.kind === 'system') continue;
    if (wantedObjects && !wantedObjects.has(o.apiName)) continue;
    if (opts.kinds && opts.kinds.length > 0 && !opts.kinds.includes(o.kind)) continue;

    objectsConsidered++;
    for (const f of o.fields) {
      fieldsConsidered++;
      const fls = f.fls;
      const status: FlsStatus = fls?.status ?? 'unknown';
      if (status === 'declared') declaredFlsFields++;
      else if (status === 'notPermissionable') notPermissionableFields++;
      else unknownFlsFields++;

      const allGrants = fls?.grants ?? [];
      for (const g of allGrants) {
        if (g.kind === 'profile') allProfiles.add(g.principal);
      }

      const matching = allGrants.filter((g) => grantMatches(g, principalFilter, opts.principalKind));
      for (const g of matching) {
        const key = `${g.kind}:${g.principal.toLowerCase()}`;
        let tally = principalMap.get(key);
        if (!tally) {
          tally = {
            principal: g.principal,
            kind: g.kind,
            label: g.label ?? null,
            readableFields: 0,
            editableFields: 0,
          };
          principalMap.set(key, tally);
        }
        if (g.read) tally.readableFields++;
        if (g.edit) tally.editableFields++;

        if (g.edit && !g.read) {
          editWithoutReadAnomalies.push({
            object: o.apiName,
            field: f.apiName,
            principal: g.principal,
            kind: g.kind,
            ref: g.ref,
          });
        }
      }

      if (status === 'declared' && matching.length === 0 && warnings.length === 0) {
        inaccessibleFields.push({
          object: o.apiName,
          field: f.apiName,
          custom: f.custom,
          type: f.type,
        });
      }

      if (f.custom && status === 'declared') {
        const editProfiles = new Set(matching.filter((g) => g.kind === 'profile' && g.edit).map((g) => g.principal)).size;
        if (editProfiles > 0) {
          customEditProfileCounts.push({ object: o.apiName, field: f.apiName, editableProfiles: editProfiles });
        }
      }

      if (f.securityClassification || (f.complianceGroup && f.complianceGroup.length > 0)) {
        classifiedFields.push({
          object: o.apiName,
          field: f.apiName,
          securityClassification: f.securityClassification ?? null,
          complianceGroup: f.complianceGroup ?? [],
          readCount: matching.filter((g) => g.read).length,
          editCount: matching.filter((g) => g.edit).length,
        });
      }
    }
  }

  const totalProfiles = allProfiles.size;
  const threshold = totalProfiles >= 2 ? Math.max(2, Math.ceil(totalProfiles / 2)) : 3;
  const broadlyEditableCustomFields = customEditProfileCounts
    .filter((c) => c.editableProfiles >= threshold || c.editableProfiles >= 3)
    .map((c) => ({ ...c, totalProfiles }))
    .sort((a, b) => b.editableProfiles - a.editableProfiles || a.object.localeCompare(b.object) || a.field.localeCompare(b.field));

  const principals = [...principalMap.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || b.editableFields - a.editableFields || a.principal.localeCompare(b.principal),
  );

  return {
    objectsConsidered,
    fieldsConsidered,
    declaredFlsFields,
    notPermissionableFields,
    unknownFlsFields,
    principals,
    inaccessibleFields,
    editWithoutReadAnomalies,
    broadlyEditableCustomFields,
    classifiedFields,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(principalFilter !== null || opts.principalKind
      ? {
          notes: [
            'A principal filter is active: inaccessibleFields lists fields with no grant from the selected principals, not fields hidden from everyone. Run the report without --principal and --principal-kind to find those.',
          ],
        }
      : {}),
  };
}
