// Strictly read-only live Salesforce Workbench-style utilities (SOQL query/explain, SOSL search,
// org limits & metadata inspection, and constrained REST GET explorer). Never sends non-GET requests
// and never returns access tokens or session identifiers.
import type { FetchLike } from './ingest/live.ts';
import { NO_MRU_HEADER, fetchWithTimeout, newestApiVersion, normaliseApiVersion, queryPagePath, salesforceErrorDetail, validateInstanceUrl } from './ingest/live.ts';
import { stripSoqlLiterals } from './soql.ts';

export interface WorkbenchClientOptions {
  instanceUrl: string;
  accessToken: string;
  apiVersion?: string;
  fetch?: FetchLike;
}

type Json = Record<string, any>;

export function validateRestGetPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('REST path must not be empty.');
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    throw new Error('REST path contains invalid control characters or backslashes.');
  }
  if (trimmed.includes('://') || trimmed.startsWith('//')) {
    throw new Error('REST path must be a relative /services/data/... path, not a full URL.');
  }
  if (!trimmed.startsWith('/services/data/')) {
    throw new Error('REST path must start with "/services/data/".');
  }
  const pathOnly = trimmed.split('?')[0] ?? '';
  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    throw new Error('REST path contains malformed percent-encoding.');
  }
  if (
    pathOnly.split('/').some((seg) => seg === '..' || seg === '.') ||
    decoded.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new Error('REST path must not contain "." or ".." traversal segments.');
  }
  // Checked after decoding too: an encoded NUL or backslash (..%00, ..%5C) must not hide a traversal.
  if (trimmed.includes('#') || /[;%\\\x00-\x1f\x7f]/.test(decoded)) {
    throw new Error(
      'REST path must not contain "#", ";", or encoded control characters, backslashes or percent signs (double encoding).',
    );
  }
  const queryIndex = trimmed.indexOf('?');
  const params = new URLSearchParams(queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '');
  assertReadOnlyResource(decoded.toLowerCase(), params);
  return trimmed;
}

const REST_ALLOWLIST_HELP =
  'rest-get only allows /services/data/, /services/data/vNN.N/ and, under a version: sobjects/..., ' +
  'query and queryAll (with ?q= or ?explain=, or a nextRecordsUrl locator), search/..., parameterizedSearch, ' +
  'limits/..., recent, ui-api/..., tooling/sobjects/..., tooling/query and tooling/search.';

// Resources that only read, by first path segment after /services/data/vNN.N/ (lower-cased).
const READ_RESOURCES = new Set(['sobjects', 'query', 'queryall', 'search', 'parameterizedsearch', 'limits', 'recent', 'ui-api']);
const TOOLING_READ_RESOURCES = new Set(['sobjects', 'query', 'search']);
// Query parameters that make an otherwise read-only GET record views or usage statistics.
const WRITING_PARAMS = new Set(['updatetracking', 'updateviewstat', 'updatemru']);

/**
 * Allowlist check for rest-get. `path` is the percent-decoded, lower-cased path without the query
 * string. Anything not listed is refused, which keeps out GET endpoints that act on the org, such as
 * tooling/executeAnonymous and tooling/runTests*.
 */
function assertReadOnlyResource(path: string, params: URLSearchParams): void {
  const refuse = (): never => {
    throw new Error(`REST path is not a read-only resource on the allowlist. ${REST_ALLOWLIST_HELP}`);
  };
  const segs = path.slice('/services/data/'.length).split('/');
  if (segs.at(-1) === '') segs.pop();
  if (segs.some((s) => s === '')) refuse();
  for (const [name, value] of params) {
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(name) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
      throw new Error('REST query parameters must not contain control characters.');
    }
    if (name.toLowerCase() === '_httpmethod') {
      throw new Error('REST parameter "_HttpMethod" overrides the HTTP method and is not allowed.');
    }
    if (WRITING_PARAMS.has(name.toLowerCase())) {
      throw new Error(`REST parameter "${name}" writes view or usage statistics to the org and is not allowed.`);
    }
  }
  if (segs.length === 0) return;
  if (!/^v\d{1,3}\.\d$/.test(segs[0]!)) refuse();
  if (segs.length === 1) return;

  let rest = segs.slice(1);
  const tooling = rest[0] === 'tooling';
  if (tooling) rest = rest.slice(1);
  const resource = rest[0] ?? '';
  if (!(tooling ? TOOLING_READ_RESOURCES : READ_RESOURCES).has(resource)) refuse();

  // Parameter names are matched in any letter case, so a "Q=" cannot carry a query past the checks.
  const valuesOf = (...names: string[]): string[] =>
    [...params].filter(([name]) => names.includes(name.toLowerCase())).map(([, value]) => value);
  if (resource === 'query' || resource === 'queryall') {
    const queries = valuesOf('q', 'explain');
    if (rest.length === 1) {
      if (queries.length === 0) refuse();
    } else if (rest.length !== 2) {
      refuse();
    }
    // The same checks as soql-run. explain= also takes a report or list view ID, which passes them.
    for (const q of queries) assertQueryText(q, 'SOQL');
  } else if (resource === 'search') {
    if (tooling && rest.length !== 1) refuse();
    // Only the bare search resource takes SOSL in q; on search/suggestions and the like q is plain
    // search text, and updateTracking / updateViewStat are refused above as parameters.
    if (rest.length === 1) for (const q of valuesOf('q')) assertQueryText(q, 'SOSL');
  } else if (resource === 'parameterizedsearch' || resource === 'recent') {
    if (rest.length !== 1) refuse();
  }
}

/**
 * Refuses SOQL/SOSL clauses that write to the org even though the statement is a SELECT or FIND:
 * FOR VIEW and FOR REFERENCE update the last-viewed/referenced dates and the recently-viewed list,
 * FOR UPDATE locks records, and UPDATE TRACKING / UPDATE VIEWSTAT write Knowledge statistics.
 * Quoted strings (and SOSL search terms) are ignored.
 */
export function assertNoWritingClauses(query: string, language: 'SOQL' | 'SOSL'): void {
  const syntax = stripSoqlLiterals(query, language === 'SOSL');
  const hit = /\bfor\s+(?:view|reference|update)\b|\bupdate\s+(?:tracking|viewstat)\b/i.exec(syntax);
  if (hit) {
    throw new Error(
      `${language} must not use "${hit[0].replace(/\s+/g, ' ').toUpperCase()}": that clause writes to the org.`,
    );
  }
}

function assertNoSemicolonsOrControls(query: string, language: 'SOQL' | 'SOSL'): void {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(query) || stripSoqlLiterals(query, language === 'SOSL').includes(';')) {
    throw new Error(`${language} query must not contain control characters, or semicolons outside quoted strings.`);
  }
}

function assertQueryText(query: string, language: 'SOQL' | 'SOSL'): void {
  assertNoSemicolonsOrControls(query, language);
  assertNoWritingClauses(query, language);
}

/**
 * The checks soql-run applies to its query, without any org call: a SELECT, no control characters,
 * no semicolon outside a quoted string and no clause that writes. Returns the trimmed query.
 */
export function assertReadOnlySoql(query: string): string {
  const trimmed = query.trim();
  if (!/^select\s+/i.test(trimmed)) {
    throw new Error('Only read-only SELECT SOQL queries are allowed.');
  }
  assertQueryText(trimmed, 'SOQL');
  return trimmed;
}

/** The checks sosl-run applies to its search, without any org call. Returns the trimmed search. */
export function assertReadOnlySosl(search: string): string {
  const trimmed = search.trim();
  if (!/^find\s+\{/i.test(trimmed)) {
    throw new Error('SOSL query must start with "FIND {...}".');
  }
  assertQueryText(trimmed, 'SOSL');
  return trimmed;
}

function createRawClient(opts: WorkbenchClientOptions) {
  const origin = validateInstanceUrl(opts.instanceUrl);
  const doFetch: FetchLike = opts.fetch ?? fetchWithTimeout();

  const getRaw = async (path: string): Promise<{ status: number; text: string; json: any }> => {
    const res = await doFetch(origin + path, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        Accept: 'application/json',
        ...NO_MRU_HEADER,
      },
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON payload */
    }
    if (!res.ok) {
      const detail = salesforceErrorDetail(parsed, opts.accessToken);
      if (res.status === 401) {
        throw new Error(`Salesforce rejected the access token (${detail}). Refresh your login and retry.`);
      }
      throw new Error(`Salesforce returned ${res.status} for ${path.split('?')[0]}: ${detail}`);
    }
    return { status: res.status, text, json: parsed };
  };

  return { origin, getRaw };
}

async function createWorkbenchClient(opts: WorkbenchClientOptions) {
  const { origin, getRaw } = createRawClient(opts);
  // Validated before any request: the version becomes part of the request path.
  let version = normaliseApiVersion(opts.apiVersion);
  if (!version) version = newestApiVersion((await getRaw('/services/data/')).json);
  return { origin, version, getRaw };
}

export interface SoqlPlan {
  leadingOperationType: string;
  fields: string[];
  cardinality: number;
  sobjectCardinality: number;
  relativeCost: number;
  sobjectType: string;
  notes?: Array<{ description?: string; fields?: string[]; tableEnumOrId?: string }>;
}

export async function executeSoql(
  opts: WorkbenchClientOptions & {
    query: string;
    explain?: boolean;
    includeDeleted?: boolean;
    maxRows?: number;
  },
) {
  const trimmed = assertReadOnlySoql(opts.query);

  const client = await createWorkbenchClient(opts);

  if (opts.explain) {
    const res = await client.getRaw(
      `/services/data/v${client.version}/query?explain=${encodeURIComponent(trimmed)}`,
    );
    const body = (res.json ?? {}) as Json;
    const plans: SoqlPlan[] = Array.isArray(body.plans) ? body.plans : [];
    const sorted = [...plans].sort((a, b) => (a.relativeCost ?? Infinity) - (b.relativeCost ?? Infinity));
    const bestPlan = sorted[0] ?? null;
    const selective = Boolean(bestPlan && typeof bestPlan.relativeCost === 'number' && bestPlan.relativeCost <= 1.0);
    const recommendations: string[] = [];

    if (plans.length === 0) {
      recommendations.push('Salesforce returned no query plans.');
    } else if (!selective) {
      recommendations.push(
        `Query is non-selective (lowest relativeCost = ${bestPlan?.relativeCost}). Add an indexed filter (Id, Name, ExternalId, lookup, or SystemModstamp) or narrow the WHERE clause.`,
      );
    }
    if (bestPlan?.leadingOperationType === 'TableScan') {
      recommendations.push('Best plan uses a TableScan; verify performance on high-volume objects.');
    }

    return {
      mode: 'explain' as const,
      apiVersion: client.version,
      sourceQuery: body.sourceQuery ?? trimmed,
      cardinalityAndCostComputed: Boolean(body.cardinalityAndCostComputed),
      selective,
      bestPlan,
      plans,
      recommendations,
    };
  }

  const maxRows = Math.max(1, Math.min(opts.maxRows ?? 200, 2000));
  const endpoint = opts.includeDeleted ? 'queryAll' : 'query';
  let page = (
    await client.getRaw(`/services/data/v${client.version}/${endpoint}?q=${encodeURIComponent(trimmed)}`)
  ).json as Json;

  const records: Json[] = [...(page.records ?? [])];
  while (page.nextRecordsUrl && records.length < maxRows) {
    const nextPath = queryPagePath(page.nextRecordsUrl, client.version);
    page = (await client.getRaw(nextPath)).json as Json;
    records.push(...(page.records ?? []));
  }

  const sliced = records.slice(0, maxRows);
  const totalSize = typeof page.totalSize === 'number' ? page.totalSize : records.length;

  return {
    mode: endpoint as 'query' | 'queryAll',
    apiVersion: client.version,
    totalSize,
    returned: sliced.length,
    truncated: sliced.length < totalSize || Boolean(page.nextRecordsUrl && records.length > maxRows),
    done: Boolean(page.done) && sliced.length >= totalSize,
    records: sliced,
  };
}

export async function executeSosl(
  opts: WorkbenchClientOptions & { search: string; maxRecords?: number },
) {
  const trimmed = assertReadOnlySosl(opts.search);

  const client = await createWorkbenchClient(opts);
  const maxRecords = Math.max(1, Math.min(opts.maxRecords ?? 200, 2000));
  const res = await client.getRaw(
    `/services/data/v${client.version}/search?q=${encodeURIComponent(trimmed)}`,
  );
  const allRecords: Json[] = Array.isArray(res.json?.searchRecords) ? res.json.searchRecords : [];
  const sliced = allRecords.slice(0, maxRecords);

  const countsByObject: Record<string, number> = {};
  for (const rec of sliced) {
    const type = typeof rec?.attributes?.type === 'string' ? rec.attributes.type : 'Unknown';
    countsByObject[type] = (countsByObject[type] ?? 0) + 1;
  }

  return {
    apiVersion: client.version,
    totalReturned: sliced.length,
    truncated: allRecords.length > sliced.length,
    countsByObject,
    records: sliced,
  };
}

export interface OrgLimitRow {
  name: string;
  max: number;
  remaining: number;
  used: number;
  usedPercent: number;
}

export async function inspectOrg(
  opts: WorkbenchClientOptions & { limitFilter?: string; topLimits?: number },
) {
  const client = await createWorkbenchClient(opts);
  const limitsBody = (await client.getRaw(`/services/data/v${client.version}/limits`)).json as Json;

  let organization: Json | null = null;
  try {
    const orgQuery =
      'SELECT Id, Name, OrganizationType, IsSandbox, InstanceName, NamespacePrefix, LanguageLocaleKey FROM Organization';
    const orgRes = (
      await client.getRaw(`/services/data/v${client.version}/query?q=${encodeURIComponent(orgQuery)}`)
    ).json as Json;
    organization = orgRes.records?.[0] ?? null;
  } catch {
    /* user may lack Organization read access */
  }

  const filterNeedle = opts.limitFilter?.trim().toLowerCase();
  const rows: OrgLimitRow[] = [];
  for (const [name, val] of Object.entries(limitsBody ?? {})) {
    if (!val || typeof val !== 'object' || typeof val.Max !== 'number' || typeof val.Remaining !== 'number') continue;
    if (filterNeedle && !name.toLowerCase().includes(filterNeedle)) continue;
    const max = val.Max;
    const remaining = val.Remaining;
    const used = Math.max(0, max - remaining);
    const usedPercent = max > 0 ? Math.round((used / max) * 1000) / 10 : 0;
    rows.push({ name, max, remaining, used, usedPercent });
  }

  rows.sort((a, b) => b.usedPercent - a.usedPercent || a.name.localeCompare(b.name));
  const topN = Math.max(1, Math.min(opts.topLimits ?? 30, 200));
  const highUtilization = rows.filter((r) => r.max > 0 && r.usedPercent >= 80);

  return {
    instanceOrigin: client.origin,
    apiVersion: client.version,
    organization: organization
      ? {
          id: organization.Id ?? null,
          name: organization.Name ?? null,
          organizationType: organization.OrganizationType ?? null,
          isSandbox: Boolean(organization.IsSandbox),
          instanceName: organization.InstanceName ?? null,
          namespacePrefix: organization.NamespacePrefix ?? null,
          languageLocaleKey: organization.LanguageLocaleKey ?? null,
        }
      : null,
    totalLimits: rows.length,
    highUtilization,
    limits: rows.slice(0, topN),
  };
}

export async function restGet(
  opts: WorkbenchClientOptions & { path: string; maxResponseChars?: number },
) {
  if (opts.apiVersion !== undefined) {
    throw new Error('rest-get takes the API version from the path (/services/data/vNN.N/...); do not pass --api-version.');
  }
  const safePath = validateRestGetPath(opts.path);
  // The version is in the path, so no version-discovery request is made.
  const client = createRawClient(opts);
  const res = await client.getRaw(safePath);
  const cap = Math.max(256, Math.min(opts.maxResponseChars ?? 100_000, 500_000));

  if (res.text.length > cap) {
    return {
      method: 'GET' as const,
      path: safePath,
      status: res.status,
      truncated: true,
      data: res.text.slice(0, cap),
    };
  }

  return {
    method: 'GET' as const,
    path: safePath,
    status: res.status,
    truncated: false,
    data: res.json ?? res.text,
  };
}
