// pgModeler-inspired model validation engine checking Salesforce schema limits,
// relationship integrity, and sharing consistency rules (SF001-SF015).
import { findCycles } from './dependencies.ts';
import type { SharingLevel, SObject } from './model.ts';
import type { ModelIndex } from './query.ts';

export type ValidationSeverity = 'error' | 'warning' | 'info';

export const ALL_VALIDATION_RULES = [
  'SF001',
  'SF002',
  'SF003',
  'SF004',
  'SF005',
  'SF006',
  'SF007',
  'SF008',
  'SF009',
  'SF010',
  'SF011',
  'SF012',
  'SF013',
  'SF014',
  'SF015',
] as const;

export type ValidationRuleId = (typeof ALL_VALIDATION_RULES)[number];

export interface ValidationIssue {
  rule: ValidationRuleId;
  severity: ValidationSeverity;
  object: string;
  field?: string;
  message: string;
  recommendation?: string;
}

export interface ValidationOptions {
  objects?: string[];
  minSeverity?: ValidationSeverity;
  rules?: string[];
  includeSystem?: boolean;
}

export interface ValidationReport {
  valid: boolean;
  objectsChecked: number;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    total: number;
  };
  issues: ValidationIssue[];
}

const SEVERITY_RANK: Record<ValidationSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

const PERMISSIVE_OWD = new Set<SharingLevel>(['ReadWrite', 'ReadWriteTransfer', 'FullAccess']);

function maxMasterDetailDepth(
  start: string,
  mdParentsOf: Map<string, Set<string>>,
  memo: Map<string, number>,
  visiting: Set<string>,
): number {
  const cached = memo.get(start);
  if (cached !== undefined) return cached;
  if (visiting.has(start)) return 0;

  visiting.add(start);
  let depth = 0;
  for (const parent of mdParentsOf.get(start) ?? []) {
    if (parent === start) continue;
    const candidate = 1 + maxMasterDetailDepth(parent, mdParentsOf, memo, visiting);
    if (candidate > depth) depth = candidate;
  }
  visiting.delete(start);
  memo.set(start, depth);
  return depth;
}

export function validateModel(index: ModelIndex, opts: ValidationOptions = {}): ValidationReport {
  const includeSystem = opts.includeSystem ?? false;
  const minRank = SEVERITY_RANK[opts.minSeverity ?? 'info'];
  const allowedRules = opts.rules && opts.rules.length > 0 ? new Set(opts.rules.map((r) => r.trim().toUpperCase())) : null;
  if (allowedRules) {
    const known = new Set<string>(ALL_VALIDATION_RULES);
    const unknown = [...allowedRules].filter((r) => !known.has(r));
    // An unknown rule would otherwise filter out every issue and report the model as valid.
    if (unknown.length > 0) throw new Error(`Unknown validation rule(s): ${unknown.join(', ')}. Known rules: ${ALL_VALIDATION_RULES.join(', ')}.`);
  }

  let targetSet: Set<string> | null = null;
  if (opts.objects && opts.objects.length > 0) {
    const resolved = opts.objects.map((name) => index.object(name));
    const stubs = resolved.filter((o) => o.stub).map((o) => o.apiName);
    // Checking nothing and answering "valid" would be a false assurance.
    if (stubs.length > 0) {
      throw new Error(`Cannot validate ${stubs.join(', ')}: known only as a relationship target, its fields and sharing were not loaded.`);
    }
    targetSet = new Set(resolved.map((o) => o.apiName));
  }

  const checkedObjects = index.model.objects.filter((o) => {
    if (o.stub) return false;
    if (targetSet) return targetSet.has(o.apiName); // an object asked for by name is checked even if it is a system object
    return includeSystem || o.kind !== 'system';
  });
  // Same false assurance: a path with no object metadata (a wrong folder in CI) would pass as "valid".
  if (checkedObjects.length === 0) {
    const loaded = index.model.objects.some((o) => !o.stub);
    throw new Error(
      loaded
        ? 'Nothing to validate: every loaded object is a system object. Include system objects (--include-system) or name objects to check.'
        : 'Nothing to validate: the source has no object metadata. Check that the path points at an SFDX project, Metadata API folder or snapshot that contains objects.',
    );
  }

  const graphObjects = index.model.objects.filter((o) => !o.stub && (includeSystem || o.kind !== 'system'));
  const graphNames = new Set(graphObjects.map((o) => o.apiName));
  const objectByName = new Map<string, SObject>(index.model.objects.map((o) => [o.apiName, o]));

  const rawIssues: ValidationIssue[] = [];
  const emit = (issue: ValidationIssue) => {
    if (allowedRules && !allowedRules.has(issue.rule)) return;
    if (SEVERITY_RANK[issue.severity] > minRank) return;
    rawIssues.push(issue);
  };

  // Master-detail graph over non-stub objects for SF003 and SF004.
  const mdParentsOf = new Map<string, Set<string>>();
  const mdAdj = new Map<string, Set<string>>();
  const cascadeAdj = new Map<string, Set<string>>();
  for (const name of graphNames) {
    mdParentsOf.set(name, new Set());
    mdAdj.set(name, new Set());
    cascadeAdj.set(name, new Set());
  }

  for (const r of index.model.relationships) {
    if (!graphNames.has(r.from) || !graphNames.has(r.to) || r.from === r.to) continue;
    if (r.kind === 'masterDetail') {
      mdParentsOf.get(r.from)!.add(r.to);
      mdAdj.get(r.from)!.add(r.to);
    }
    if (r.cascadeDelete) {
      cascadeAdj.get(r.from)!.add(r.to);
    }
  }

  const mdCycles = findCycles(graphNames, mdAdj);
  const mdCycleMembers = new Set<string>(mdCycles.flat());
  for (const cycle of mdCycles) {
    const anchor = cycle[0]!;
    if (targetSet && !cycle.some((n) => targetSet.has(n))) continue;
    emit({
      rule: 'SF004',
      severity: 'error',
      object: anchor,
      message: `Master-detail cycle detected among: ${cycle.join(', ')}.`,
      recommendation: 'Break the master-detail cycle by converting at least one relationship to a Lookup.',
    });
  }

  const cascadeCycles = findCycles(graphNames, cascadeAdj);
  for (const cycle of cascadeCycles) {
    if (cycle.every((n) => mdCycleMembers.has(n))) continue;
    const anchor = cycle[0]!;
    if (targetSet && !cycle.some((n) => targetSet.has(n))) continue;
    emit({
      rule: 'SF004',
      severity: 'warning',
      object: anchor,
      message: `Cascade-delete relationship cycle detected among: ${cycle.join(', ')}.`,
      recommendation: 'Review cascadeDelete behaviour across these objects to avoid recursive delete locks.',
    });
  }

  const mdDepthMemo = new Map<string, number>();

  // SF009: Duplicate childRelationshipName on the same parent object.
  const checkChildRelationshipNames = (parent: string): void => {
    const seenChildNames = new Map<string, Array<{ from: string; field: string }>>();
    for (const r of index.in(parent)) {
      if (!r.childRelationshipName) continue;
      const key = r.childRelationshipName.toLowerCase();
      const list = seenChildNames.get(key);
      if (list) list.push({ from: r.from, field: r.field });
      else seenChildNames.set(key, [{ from: r.from, field: r.field }]);
    }
    for (const [, refs] of seenChildNames) {
      const uniquePairs = new Map(refs.map((x) => [`${x.from}.${x.field}`, x]));
      if (uniquePairs.size > 1) {
        const sample = index.in(parent).find((r) => r.from === refs[0]!.from && r.field === refs[0]!.field)!;
        emit({
          rule: 'SF009',
          severity: 'warning',
          object: parent,
          message: `Duplicate child relationship name "${sample.childRelationshipName}" on parent ${parent} from: ${[...uniquePairs.keys()].sort().join(', ')}.`,
          recommendation: 'Rename one of the child relationship names to avoid SOQL subquery collisions.',
        });
      }
    }
  };

  // A parent that is only a stub (not in an offline project) can still have two children that
  // claim the same related-list name, and those children are what the user is validating.
  const checkedNames = new Set(checkedObjects.map((o) => o.apiName));
  for (const o of index.model.objects) {
    if (o.stub && index.in(o.apiName).some((r) => checkedNames.has(r.from))) checkChildRelationshipNames(o.apiName);
  }

  for (const o of checkedObjects) {
    const outEdges = index.out(o.apiName);

    // SF001: Self-referencing master-detail
    for (const r of outEdges) {
      if (r.kind === 'masterDetail' && r.selfReference) {
        emit({
          rule: 'SF001',
          severity: 'error',
          object: o.apiName,
          field: r.field,
          message: `Field ${o.apiName}.${r.field} is a self-referencing master-detail relationship, which Salesforce prohibits.`,
          recommendation: 'Use a lookup or hierarchy relationship instead of master-detail for self-references.',
        });
      }
    }

    // SF002: More than 2 master-detail fields on one object
    const mdFields = [...new Set(outEdges.filter((r) => r.kind === 'masterDetail').map((r) => r.field))].sort();
    if (mdFields.length > 2) {
      emit({
        rule: 'SF002',
        severity: 'error',
        object: o.apiName,
        message: `${o.apiName} has ${mdFields.length} master-detail fields (${mdFields.join(', ')}), exceeding Salesforce's limit of 2 per object.`,
        recommendation: 'Convert excess master-detail relationships to required lookups.',
      });
    }

    // SF003: Master-detail depth > 3
    if (mdFields.length > 0 && !mdCycleMembers.has(o.apiName)) {
      const depth = maxMasterDetailDepth(o.apiName, mdParentsOf, mdDepthMemo, new Set());
      if (depth > 3) {
        emit({
          rule: 'SF003',
          severity: 'error',
          object: o.apiName,
          message: `${o.apiName} sits at master-detail hierarchy depth ${depth}, exceeding Salesforce's 3-level limit.`,
          recommendation: 'Replace a deeper master-detail link in the chain with a lookup relationship.',
        });
      }
    }

    // SF005: ControlledByParent without known parent or with stub parent
    if (o.sharing.internal.level === 'ControlledByParent') {
      if (o.sharing.controlledBy.length === 0) {
        if (o.apiName === 'Task' || o.apiName === 'Event') {
          emit({
            rule: 'SF005',
            severity: 'info',
            object: o.apiName,
            message: `${o.apiName} uses ControlledByParent via polymorphic WhatId/WhoId activity parents.`,
          });
        } else {
          emit({
            rule: 'SF005',
            severity: o.kind === 'custom' ? 'error' : 'warning',
            object: o.apiName,
            message: `${o.apiName} has internal OWD ControlledByParent, but no controlling parent object could be resolved.`,
            recommendation: 'Verify the master-detail or standard parent link is loaded in the model.',
          });
        }
      } else {
        for (const parentName of o.sharing.controlledBy) {
          const parent = objectByName.get(parentName);
          if (!parent || parent.stub) {
            emit({
              rule: 'SF005',
              severity: 'warning',
              object: o.apiName,
              message: `${o.apiName} inherits sharing from ${parentName}, which is missing or only loaded as a stub.`,
              recommendation: `Include ${parentName} in the model load to verify the effective sharing posture.`,
            });
          }
        }
      }
    }

    // SF006: Conflicting sharing evidence
    for (const axis of ['internal', 'external'] as const) {
      if (o.sharing[axis].status === 'conflict') {
        emit({
          rule: 'SF006',
          severity: 'warning',
          object: o.apiName,
          message: `${o.apiName} has conflicting ${axis} sharing evidence: ${o.sharing[axis].note ?? ''}`.trim(),
          recommendation: 'Confirm effective OWD in Setup > Sharing Settings.',
        });
      }
    }

    // SF007: Unresolved relationship targets (stubs)
    const stubTargets = new Map<string, string[]>();
    for (const r of outEdges) {
      const target = objectByName.get(r.to);
      if (target?.stub) {
        const list = stubTargets.get(r.field);
        if (list) list.push(r.to);
        else stubTargets.set(r.field, [r.to]);
      }
    }
    for (const [field, targets] of [...stubTargets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const uniqueTargets = [...new Set(targets)].sort();
      emit({
        rule: 'SF007',
        severity: 'warning',
        object: o.apiName,
        field,
        message: `${o.apiName}.${field} references unresolved stub target(s): ${uniqueTargets.join(', ')}.`,
        recommendation: 'Load the target object metadata or include it in the live org object filter.',
      });
    }

    // SF008: Incomplete describe or unknown internal sharing on shared object kinds
    if (!o.fieldsLoaded) {
      emit({
        rule: 'SF008',
        severity: 'warning',
        object: o.apiName,
        message: `${o.apiName} fields could not be loaded (fieldsLoaded = false).`,
        recommendation: 'Check model warnings and user API permissions for describe failures.',
      });
    }
    if ((o.kind === 'standard' || o.kind === 'custom') && o.sharing.internal.status === 'unknown') {
      emit({
        rule: 'SF008',
        severity: 'warning',
        object: o.apiName,
        message: `${o.apiName} internal sharing default is Unknown.`,
        recommendation: 'Ensure the object metadata file or Tooling EntityDefinition access is available.',
      });
    }

    checkChildRelationshipNames(o.apiName);

    // SF010: Permissive OWD on custom objects or external axis
    if (o.kind === 'custom' && PERMISSIVE_OWD.has(o.sharing.internal.level)) {
      emit({
        rule: 'SF010',
        severity: 'warning',
        object: o.apiName,
        message: `Custom object ${o.apiName} has permissive internal OWD "${o.sharing.internal.level}".`,
        recommendation: 'Consider defaulting custom objects to Private and granting access via sharing rules or permission sets.',
      });
    }
    if ((o.kind === 'standard' || o.kind === 'custom') && PERMISSIVE_OWD.has(o.sharing.external.level)) {
      emit({
        rule: 'SF010',
        severity: 'warning',
        object: o.apiName,
        message: `${o.apiName} has permissive external OWD "${o.sharing.external.level}".`,
        recommendation: 'Restrict external sharing to Private unless unauthenticated/portal users require broad visibility.',
      });
    }

    // SF011: External OWD unstated
    if (
      (o.kind === 'standard' || o.kind === 'custom') &&
      o.sharing.internal.status !== 'unknown' &&
      o.sharing.external.status === 'unknown'
    ) {
      emit({
        rule: 'SF011',
        severity: 'info',
        object: o.apiName,
        message: `${o.apiName} has an internal OWD (${o.sharing.internal.level}) but no stated external OWD.`,
        recommendation: 'Specify <externalSharingModel> or verify whether external sharing is disabled in the org.',
      });
    }

    // SF012: Undocumented custom object / custom fields
    if (o.kind === 'custom') {
      const customFieldsNoDesc = o.fields.filter((f) => f.custom && !f.description).length;
      if (!o.description || customFieldsNoDesc > 0) {
        const parts: string[] = [];
        if (!o.description) parts.push('missing object description');
        if (customFieldsNoDesc > 0) parts.push(`${customFieldsNoDesc} custom field(s) missing descriptions`);
        emit({
          rule: 'SF012',
          severity: 'info',
          object: o.apiName,
          message: `Custom object ${o.apiName} is partially undocumented (${parts.join('; ')}).`,
          recommendation: 'Add descriptions/help text to custom metadata for clearer data dictionaries.',
        });
      }
    }

    // SF013: Required custom lookup without cascadeDelete
    for (const f of o.fields) {
      if (f.custom && f.required && f.relationshipKind === 'lookup' && !f.cascadeDelete && f.referenceTo.length > 0) {
        emit({
          rule: 'SF013',
          severity: 'warning',
          object: o.apiName,
          field: f.apiName,
          message: `Required custom lookup ${o.apiName}.${f.apiName} -> ${f.referenceTo.join(', ')} does not cascade deletes.`,
          recommendation: 'Confirm deleteConstraint is intentionally Restrict (blocks parent deletion) rather than MasterDetail.',
        });
      }

      // SF014: FLS edit granted without read
      if (f.fls?.status === 'declared') {
        for (const g of f.fls.grants) {
          if (g.edit && !g.read) {
            emit({
              rule: 'SF014',
              severity: 'warning',
              object: o.apiName,
              field: f.apiName,
              message: `${o.apiName}.${f.apiName} grants Edit without Read to ${g.kind} "${g.principal}".`,
              recommendation: 'Verify FieldPermissions; Salesforce expects Read alongside Edit.',
            });
          }
        }
        // SF015: Custom field with 0 FLS grants (hidden from every profile & permission set)
        if (f.custom && f.fls.grants.length === 0) {
          emit({
            rule: 'SF015',
            severity: 'info',
            object: o.apiName,
            field: f.apiName,
            message: `Custom field ${o.apiName}.${f.apiName} has 0 FLS grants across all Profiles and Permission Sets.`,
            recommendation: 'Confirm whether this field is intentionally hidden or needs FLS granted.',
          });
        }
      }
    }
  }

  rawIssues.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.rule.localeCompare(b.rule) ||
      a.object.localeCompare(b.object) ||
      (a.field ?? '').localeCompare(b.field ?? ''),
  );

  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const issue of rawIssues) {
    if (issue.severity === 'error') errors++;
    else if (issue.severity === 'warning') warnings++;
    else infos++;
  }

  return {
    valid: errors === 0,
    objectsChecked: checkedObjects.length,
    summary: {
      errors,
      warnings,
      infos,
      total: rawIssues.length,
    },
    issues: rawIssues,
  };
}
