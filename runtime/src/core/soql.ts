// FLS-aware SOQL query builder using the loaded OrgModel and relationship graph.
import { principalKey, resolveFlsPrincipals } from './fls.ts';
import type { Field } from './model.ts';
import type { ModelIndex } from './query.ts';

export interface BuildSoqlOptions {
  object: string;
  fields?: string[];
  fieldMode?: 'keys' | 'all' | 'custom';
  includeParents?: string[];
  includeChildren?: string[];
  forPrincipal?: string;
  where?: string;
  orderBy?: string;
  limit?: number;
}

export interface BuiltSoql {
  object: string;
  soql: string;
  selectedFields: string[];
  parentFields: string[];
  childSubqueries: string[];
  excludedByFls: string[];
  warnings: string[];
}

function isReadableByPrincipal(field: Field, principals: ReadonlyMap<string, string>): 'allow' | 'deny' | 'unknown' {
  if (!field.fls || field.fls.status === 'unknown') return 'unknown';
  if (field.fls.status === 'notPermissionable') return 'allow';
  const matched = field.fls.grants.some((g) => g.read && principals.has(principalKey(g)));
  return matched ? 'allow' : 'deny';
}

function pickTargetDisplayField(index: ModelIndex, objectName: string): string {
  const target = index.object(objectName);
  if (target.stub) return 'Name';
  if (target.fields.some((f) => f.apiName === 'Name')) return 'Name';
  if (target.fields.some((f) => f.apiName === 'Subject')) return 'Subject';
  if (target.fields.some((f) => f.apiName === 'CaseNumber')) return 'CaseNumber';
  return 'Id';
}

/**
 * Blanks out complete single-quoted string literals (honouring backslash escapes) and, for SOSL,
 * the `{...}` search terms, so that keyword and semicolon checks only see query syntax. An
 * unterminated literal is left in place, so its contents are still checked.
 */
export function stripSoqlLiterals(text: string, sosl = false): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const open = text[i]!;
    const close = open === "'" ? "'" : sosl && open === '{' ? '}' : null;
    if (!close) {
      out += open;
      i++;
      continue;
    }
    let j = i + 1;
    while (j < text.length && text[j] !== close) j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length) return out + text.slice(i); // unterminated: keep it visible
    out += open + close;
    i = j + 1;
  }
  return out;
}

function sanitizeClause(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (/[\x00-\x1f]/.test(trimmed) || stripSoqlLiterals(trimmed).includes(';')) {
    throw new Error(
      `Invalid ${label} clause: must not contain control characters, or semicolons outside quoted strings.`,
    );
  }
  return trimmed;
}

export function buildSoql(index: ModelIndex, opts: BuildSoqlOptions): BuiltSoql {
  const o = index.object(opts.object);
  const warnings: string[] = [];
  const excludedByFls: string[] = [];

  let candidates: Field[];
  if (opts.fields && opts.fields.length > 0) {
    const byLower = new Map(o.fields.map((f) => [f.apiName.toLowerCase(), f]));
    candidates = [];
    for (const req of opts.fields) {
      const hit = byLower.get(req.toLowerCase());
      if (!hit) {
        const close = o.fields
          .filter((f) => f.apiName.toLowerCase().includes(req.toLowerCase()))
          .slice(0, 6)
          .map((f) => f.apiName);
        throw new Error(
          `Object ${o.apiName} has no field named "${req}".${close.length ? ` Did you mean: ${close.join(', ')}?` : ''}`,
        );
      }
      if (!candidates.includes(hit)) candidates.push(hit);
    }
  } else {
    const mode = opts.fieldMode ?? 'keys';
    if (mode === 'custom') {
      candidates = o.fields.filter((f) => f.apiName === 'Id' || f.custom);
    } else if (mode === 'all') {
      candidates = o.fields.slice(0, 60);
      if (o.fields.length > 60) {
        warnings.push(`Truncated base field list from ${o.fields.length} to 60 fields.`);
      }
    } else {
      candidates = o.fields.filter(
        (f) =>
          f.apiName === 'Id' ||
          f.apiName === 'Name' ||
          f.required ||
          f.externalId ||
          f.referenceTo.length > 0,
      );
      if (candidates.length === 0) candidates = o.fields.slice(0, 10);
    }
  }

  let selectedFields: string[];
  let principals: ReadonlyMap<string, string> | null = null;
  let noMatchWarningAt = -1;
  if (opts.forPrincipal) {
    const { matches, exact } = resolveFlsPrincipals(index, opts.forPrincipal);
    const names = [...new Set(matches.values())].sort();
    if (matches.size === 0) {
      // Worded once the fields are filtered: whether anything was excluded depends on the FLS data.
      noMatchWarningAt = warnings.length;
    } else if (matches.size > 1) {
      warnings.push(
        `"${opts.forPrincipal}" matches ${matches.size} principals (${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}). A field is kept when any of them can read it.`,
      );
    } else if (!exact) {
      warnings.push(`"${opts.forPrincipal}" was matched to ${names[0]}.`);
    }
    principals = matches;
    selectedFields = [];
    let unknownCount = 0;
    for (const f of candidates) {
      const verdict = isReadableByPrincipal(f, matches);
      if (verdict === 'deny') {
        excludedByFls.push(f.apiName);
      } else {
        if (verdict === 'unknown') unknownCount++;
        selectedFields.push(f.apiName);
      }
    }
    if (unknownCount > 0) {
      warnings.push(`${unknownCount} selected field(s) have Unknown FLS status and were kept.`);
    }
    if (selectedFields.length === 0) {
      selectedFields.push('Id');
    }
  } else {
    selectedFields = candidates.map((f) => f.apiName);
    if (selectedFields.length === 0) selectedFields.push('Id');
  }

  // With --for-principal, a field on a related object is held to the same rule as a base field:
  // dropped when the loaded FLS says the principal cannot read it, kept when FLS is unknown.
  const denied = (objectName: string, fieldName: string): boolean => {
    if (!principals) return false;
    const target = index.object(objectName);
    const f = target.stub ? undefined : target.fields.find((x) => x.apiName === fieldName);
    if (!f || isReadableByPrincipal(f, principals) !== 'deny') return false;
    const label = `${target.apiName}.${fieldName}`;
    if (!excludedByFls.includes(label) && !(target.apiName === o.apiName && excludedByFls.includes(fieldName))) excludedByFls.push(label);
    return true;
  };

  const parentFields: string[] = [];
  for (const req of opts.includeParents ?? []) {
    const lower = req.toLowerCase();
    const rel = index
      .out(o.apiName)
      .find(
        (r) =>
          !r.polymorphic &&
          r.relationshipName &&
          (r.field.toLowerCase() === lower ||
            r.relationshipName.toLowerCase() === lower ||
            r.to.toLowerCase() === lower),
      );
    if (!rel || !rel.relationshipName) {
      throw new Error(`No traversable parent relationship matching "${req}" found on ${o.apiName}.`);
    }
    if (denied(o.apiName, rel.field)) {
      warnings.push(`Parent ${rel.relationshipName} was left out: "${opts.forPrincipal}" cannot read ${o.apiName}.${rel.field}.`);
      continue;
    }
    const pickedDisplay = pickTargetDisplayField(index, rel.to);
    const displayField = pickedDisplay !== 'Id' && denied(rel.to, pickedDisplay) ? 'Id' : pickedDisplay;
    const expr = displayField === 'Id' ? `${rel.relationshipName}.Id` : `${rel.relationshipName}.Id, ${rel.relationshipName}.${displayField}`;
    for (const part of expr.split(', ')) {
      if (!parentFields.includes(part)) parentFields.push(part);
    }
  }

  const childSubqueries: string[] = [];
  for (const req of opts.includeChildren ?? []) {
    const lower = req.toLowerCase();
    const rel = index
      .in(o.apiName)
      .find(
        (r) =>
          r.childRelationshipName &&
          (r.from.toLowerCase() === lower || r.childRelationshipName.toLowerCase() === lower),
      );
    if (!rel || !rel.childRelationshipName) {
      throw new Error(`No child relationship matching "${req}" found on ${o.apiName}.`);
    }
    if (denied(rel.from, rel.field)) {
      warnings.push(`Child ${rel.childRelationshipName} was left out: "${opts.forPrincipal}" cannot read ${rel.from}.${rel.field}.`);
      continue;
    }
    const pickedChildDisplay = pickTargetDisplayField(index, rel.from);
    const childDisplay = pickedChildDisplay !== 'Id' && denied(rel.from, pickedChildDisplay) ? 'Id' : pickedChildDisplay;
    const subFields = childDisplay === 'Id' ? 'Id' : `Id, ${childDisplay}`;
    const sub = `(SELECT ${subFields} FROM ${rel.childRelationshipName})`;
    if (!childSubqueries.includes(sub)) childSubqueries.push(sub);
  }

  if (noMatchWarningAt >= 0) {
    const p = opts.forPrincipal;
    const modelHasFls = index.model.objects.some((obj) => obj.fields.some((f) => f.fls?.status === 'declared'));
    let message: string;
    if (excludedByFls.length > 0) {
      message = `No profile or permission set matching "${p}" has any field permission in this model, so every permissionable field was excluded. Check the name with "fls --report".`;
    } else if (!modelHasFls) {
      message = `The model has no field permissions, so nothing was filtered for "${p}".`;
    } else {
      message = `No profile or permission set matching "${p}" has any field permission in this model. None of the selected fields has declared FLS, so nothing was excluded. Check the name with "fls --report".`;
    }
    warnings.splice(noMatchWarningAt, 0, message);
  }

  const selectItems = [...selectedFields, ...parentFields, ...childSubqueries];
  const clauses: string[] = [`SELECT ${selectItems.join(', ')}`, `FROM ${o.apiName}`];

  if (opts.where && opts.where.trim()) {
    const w = sanitizeClause(opts.where, 'WHERE').replace(/^where\s+/i, '');
    clauses.push(`WHERE ${w}`);
  }
  if (opts.orderBy && opts.orderBy.trim()) {
    const ob = sanitizeClause(opts.orderBy, 'ORDER BY').replace(/^order\s+by\s+/i, '');
    clauses.push(`ORDER BY ${ob}`);
  }
  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 50_000) {
      throw new Error('SOQL LIMIT must be an integer between 1 and 50000.');
    }
    clauses.push(`LIMIT ${opts.limit}`);
  }

  return {
    object: o.apiName,
    soql: clauses.join(' '),
    selectedFields,
    parentFields,
    childSubqueries,
    excludedByFls,
    warnings,
  };
}
