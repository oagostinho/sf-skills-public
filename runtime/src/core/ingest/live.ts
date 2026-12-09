// Live ingestion over the Salesforce REST and Tooling APIs. Read-only by construction: the only
// requests this module can build are GETs, either direct or as GET subrequests of a composite call.
import type { Field, FlsGrant, FlsPrincipalKind, ObjectKind, OrgModel, RelationshipKind, SharingEvidence, SObject } from '../model.ts';
import {
  SCHEMA_VERSION,
  buildRelationships,
  classifyByName,
  emptySharing,
  namespaceOf,
  notPermissionableFls,
  resolveControlledBy,
  sortModel,
  unknownFls,
} from '../model.ts';
import { EXTERNAL_UNKNOWN_NOTE, ORGANIZATION_DEFAULT_FIELDS, evidence, reconcile } from '../sharing.ts';

/**
 * Salesforce adds a record read through sObject Rows to the user's Recent Items (and sets its
 * LastViewedDate) unless this header says not to. Sent on every request so that reads write nothing.
 */
export const NO_MRU_HEADER = { 'Sforce-Mru': 'updateMru=false' } as const;

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

export interface LiveOptions {
  instanceUrl: string;
  accessToken: string;
  /** e.g. "62.0". Defaults to the newest version the org offers. */
  apiVersion?: string;
  /** Limit ingestion to these objects. Default: every object except system ones. */
  objects?: string[];
  /** Include Share/History/Feed/ChangeEvent objects. */
  includeSystem?: boolean;
  /** Read FieldPermissions for Field-Level Security. Default true. */
  includeFls?: boolean;
  label?: string;
  synthetic?: boolean;
  fetch?: FetchLike;
  concurrency?: number;
  /** Base delay for retries, in ms. Tests set this to 0. */
  retryDelayMs?: number;
  /** Per-request timeout when the built-in fetch is used. Default 120 s. */
  requestTimeoutMs?: number;
  /** Stop reading FieldPermissions after this many rows and report FLS as Unknown. Default 250,000. */
  maxFlsRows?: number;
  onProgress?: (done: number, total: number, stage: string) => void;
}

const DESCRIBES_PER_CALL = 25;
const NAMES_PER_SHARING_QUERY = 50;
const ALLOWED_HOST = /(^|\.)(salesforce\.com|force\.com|salesforce\.mil|cloudforce\.com|sfcrmproducts\.cn)$/i;

/** Rejects anything that is not an https Salesforce host, so a token is never sent elsewhere. */
export function validateInstanceUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('The instance URL is invalid. Expected something like https://yourdomain.my.salesforce.com');
  }
  if (url.protocol !== 'https:') throw new Error('The instance URL must use https.');
  if (!ALLOWED_HOST.test(url.hostname)) {
    throw new Error(`${url.hostname} is not a Salesforce host; refusing to send the access token there.`);
  }
  return url.origin;
}

/**
 * Accepts "62.0" or "v62.0" and returns "62.0". The version is interpolated into request paths, so
 * anything else (for example "62.0/../../apexrest/x") is refused rather than sent with the token.
 */
export function normaliseApiVersion(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const version = raw.trim().replace(/^v/i, '');
  if (!/^\d{1,3}\.\d$/.test(version)) {
    throw new Error(`"${raw}" is not a Salesforce API version. Expected something like "62.0".`);
  }
  return version;
}

/** Picks the newest version from the /services/data/ listing, ignoring entries that are not versions. */
export function newestApiVersion(listing: unknown): string {
  const versions = (Array.isArray(listing) ? listing : [])
    .map((v) => (typeof v?.version === 'string' ? v.version : ''))
    .filter((v) => /^\d{1,3}\.\d$/.test(v))
    .sort((a, b) => Number(a) - Number(b));
  const newest = versions.at(-1);
  if (!newest) throw new Error('The org did not list any API versions.');
  return newest;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** A continuation must point to a REST or Tooling query result in the active API version. */
export function queryPagePath(raw: unknown, version: string): string {
  const prefix = `/services/data/v${version}/`;
  const locator = /^(?:tooling\/query|query(?:all)?)\/[A-Z0-9_-][A-Z0-9._~=-]*$/i;
  if (typeof raw === 'string' && raw.startsWith(prefix) && locator.test(raw.slice(prefix.length))) return raw;
  throw new Error('Salesforce returned an invalid query continuation URL.');
}

/**
 * The fetch used when the caller supplies none: global fetch with a per-request timeout, so a
 * stalled connection fails the tool call instead of hanging it.
 */
export function fetchWithTimeout(timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS): FetchLike {
  return async (url, init) => {
    try {
      const response = await globalThis.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      if (response.status >= 300 && response.status < 400) {
        throw new Error('Salesforce redirected the request. Check the instance URL for your org.');
      }
      return response;
    } catch (err) {
      if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') {
        throw new Error(`Salesforce did not answer within ${Math.round(timeoutMs / 1000)} s (${new URL(url).pathname}).`);
      }
      throw err;
    }
  };
}

class SalesforceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Json = Record<string, any>;

/** Only show the API's structured diagnostic, with the active credential removed before truncation. */
export function salesforceErrorDetail(body: unknown, token: string): string {
  const first = Array.isArray(body) ? body[0] : body;
  if (!first || typeof first !== 'object' || !('message' in first) || typeof first.message !== 'string') {
    return 'No structured error details from Salesforce';
  }
  const code = 'errorCode' in first && typeof first.errorCode === 'string' ? first.errorCode : 'ERROR';
  const detail = `${code}: ${first.message}`;
  return (token ? detail.replaceAll(token, '[REDACTED]') : detail).slice(0, 300);
}

function createClient(opts: LiveOptions) {
  const origin = validateInstanceUrl(opts.instanceUrl);
  const doFetch: FetchLike = opts.fetch ?? fetchWithTimeout(opts.requestTimeoutMs);
  const retryDelay = opts.retryDelayMs ?? 500;
  let calls = 0;

  const send = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<Json> => {
    // Some paths come from the org's own replies (nextRecordsUrl). One that is not an API path could
    // change the host the token is sent to, because it is appended to the origin.
    if (!path.startsWith('/services/data/')) {
      throw new Error('Refusing a request path that does not start with /services/data/.');
    }
    for (let attempt = 0; ; attempt++) {
      calls++;
      const res = await doFetch(origin + path, {
        method,
        headers: {
          Authorization: `Bearer ${opts.accessToken}`,
          Accept: 'application/json',
          ...NO_MRU_HEADER,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const raw = await res.text();
      if (res.ok) {
        if (!raw) return {};
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        if (parsed === null || typeof parsed !== 'object') {
          throw new SalesforceError(res.status, `Salesforce answered ${path.split('?')[0]} with something that is not JSON; the instance URL may point at a login or maintenance page.`);
        }
        return parsed as Json;
      }
      const transient = res.status === 429 || res.status >= 500;
      if (transient && attempt < 3) {
        await new Promise((r) => setTimeout(r, retryDelay * 2 ** attempt));
        continue;
      }
      let errorBody: unknown;
      try {
        errorBody = JSON.parse(raw);
      } catch {
        /* Proxy and login pages can contain private details. */
      }
      const detail = salesforceErrorDetail(errorBody, opts.accessToken);
      if (res.status === 401) {
        throw new SalesforceError(401, `Salesforce rejected the access token (${detail}). It may have expired; get a new one and load again.`);
      }
      throw new SalesforceError(res.status, `Salesforce returned ${res.status} for ${path.split('?')[0]}: ${detail}`);
    }
  };

  return {
    origin,
    callCount: () => calls,
    get: (path: string) => send('GET', path),
    /** Runs up to 25 GETs as one composite call. Every subrequest is a GET; nothing else can be expressed here. */
    compositeGet: async (version: string, urls: string[]): Promise<Array<{ status: number; body: any }>> => {
      const response = await send('POST', `/services/data/v${version}/composite`, {
        allOrNone: false,
        compositeRequest: urls.map((url, i) => ({ method: 'GET', url, referenceId: `r${i}` })),
      });
      const byRef = new Map<string, Json>((response.compositeResponse ?? []).map((r: Json) => [r.referenceId, r]));
      return urls.map((_, i) => {
        const r = byRef.get(`r${i}`);
        return { status: r?.httpStatusCode ?? 0, body: r?.body };
      });
    },
    /** Fallback for orgs where /composite refuses describe URLs. Each subrequest counts as an API call. */
    batchGet: async (version: string, urls: string[]): Promise<Array<{ status: number; body: any }>> => {
      const response = await send('POST', `/services/data/v${version}/composite/batch`, {
        batchRequests: urls.map((url) => ({ method: 'GET', url: url.replace(/^\/services\/data\//, '') })),
      });
      return urls.map((_, i) => {
        const r = (response.results ?? [])[i];
        return { status: r?.statusCode ?? 0, body: r?.result };
      });
    },
  };
}

async function pool<T, R>(items: T[], size: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i]!);
      }
    }),
  );
  return results;
}

const chunk = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

function relationshipKind(objectName: string, f: Json): RelationshipKind {
  // relationshipOrder (0 or 1) is only set on master-detail fields.
  if (f.relationshipOrder !== null && f.relationshipOrder !== undefined) return 'masterDetail';
  // On external objects, describe states the relationship type outright.
  if (f.extraTypeInfo === 'externallookup') return 'externalLookup';
  if (f.extraTypeInfo === 'indirectlookup') return 'indirectLookup';
  const targets: string[] = f.referenceTo ?? [];
  // Any object can hold an external lookup; what defines it is that the parent is an external object.
  if (targets.some((t) => t.endsWith('__x'))) return 'externalLookup';
  if (f.referenceTargetField) return 'indirectLookup';
  if (objectName === 'User' && f.custom && targets.length === 1 && targets[0] === 'User') return 'hierarchy';
  return 'lookup';
}

/** Converts one sObject describe result into canonical fields. */
export function fieldsFromDescribe(objectName: string, describe: Json): Field[] {
  return ((describe.fields ?? []) as Json[]).map((f) => {
    const referenceTo: string[] = f.type === 'reference' ? (f.referenceTo ?? []) : [];
    const kind = referenceTo.length > 0 ? relationshipKind(objectName, f) : null;
    const permissionable = typeof f.permissionable === 'boolean' ? f.permissionable : null;
    const compoundFieldName =
      typeof f.compoundFieldName === 'string' && f.compoundFieldName !== f.name ? f.compoundFieldName : null;
    const picklistValues =
      Array.isArray(f.picklistValues) && f.picklistValues.length > 0
        ? (f.picklistValues as Json[]).map((p) => ({
            value: String(p.value ?? ''),
            label: p.label !== undefined && p.label !== null ? String(p.label) : null,
            active: p.active !== false,
            defaultValue: Boolean(p.defaultValue),
          }))
        : undefined;
    return {
      apiName: f.name,
      label: f.label ?? null,
      type: f.type ?? 'Unknown',
      custom: Boolean(f.custom),
      required: f.nillable === false && f.type !== 'boolean' && !f.defaultedOnCreate && f.name !== 'Id',
      unique: Boolean(f.unique),
      externalId: Boolean(f.externalId),
      calculated: Boolean(f.calculated),
      length: typeof f.length === 'number' && f.length > 0 ? f.length : null,
      precision: typeof f.precision === 'number' && f.precision > 0 ? f.precision : null,
      scale: typeof f.scale === 'number' && f.precision > 0 ? f.scale : null,
      description: f.inlineHelpText ?? null,
      referenceTo,
      relationshipName: f.relationshipName ?? null,
      childRelationshipName: null,
      relationshipKind: kind,
      cascadeDelete: kind === 'masterDetail' || Boolean(f.cascadeDelete),
      ...(compoundFieldName ? { compoundFieldName } : {}),
      ...(picklistValues ? { picklistValues } : {}),
      fls:
        permissionable === false
          ? notPermissionableFls('Salesforce does not govern this field with Field-Level Security (permissionable = false).')
          : unknownFls(permissionable),
    };
  });
}

const soql = (version: string, tooling: boolean, query: string): string =>
  `/services/data/v${version}/${tooling ? 'tooling/' : ''}query?q=${encodeURIComponent(query)}`;

/** Reads the data model of a live org. Makes no changes to the org. */
export async function loadLive(opts: LiveOptions): Promise<OrgModel> {
  const client = createClient(opts);
  const warnings: string[] = [];
  const progress = opts.onProgress ?? (() => {});

  // Validated before the client exists, so a bad version never reaches the network.
  let version = normaliseApiVersion(opts.apiVersion);
  if (!version) version = newestApiVersion(await client.get('/services/data/'));

  const global = await client.get(`/services/data/v${version}/sobjects`);
  const listed = new Map<string, Json>(((global.sobjects ?? []) as Json[]).map((s) => [s.name, s]));

  let names: string[];
  if (opts.objects && opts.objects.length > 0) {
    const byLower = new Map([...listed.keys()].map((n) => [n.toLowerCase(), n]));
    const wantedNames = new Set<string>();
    for (const wanted of opts.objects) {
      const actual = byLower.get(wanted.toLowerCase());
      if (actual) wantedNames.add(actual);
      else warnings.push(`${wanted} was requested but the org does not list it for this user.`);
    }
    names = [...wantedNames];
  } else {
    names = [...listed.keys()].filter((n) => opts.includeSystem || classifyByName(n) !== 'system');
    const skipped = listed.size - names.length;
    if (skipped > 0) warnings.push(`${skipped} system object(s) (Share, History, Feed, ChangeEvent, Tag) were left out. Load with --include-system to add them.`);
  }

  // Describes: 25 per composite call, a few calls in parallel.
  const describes = new Map<string, Json>();
  let useBatch = false;
  let done = 0;
  const switchToBatch = (why: string) => {
    useBatch = true;
    warnings.push(`/composite refused describe requests (${why}); used /composite/batch instead, which costs one API call per object.`);
  };
  const describeGroup = async (group: string[]) => {
    const urls = group.map((n) => `/services/data/v${version}/sobjects/${encodeURIComponent(n)}/describe`);
    let results: Array<{ status: number; body: any }>;
    if (!useBatch) {
      try {
        results = await client.compositeGet(version!, urls);
        // Salesforce can answer 200 overall while rejecting every subrequest.
        if (results.length > 0 && results.every((r) => r.status === 400 || r.status === 405 || r.status === 0)) {
          switchToBatch(`every subrequest returned ${results[0]!.status}`);
          results = await client.batchGet(version!, urls);
        }
      } catch (err) {
        if (!(err instanceof SalesforceError) || err.status === 401 || err.status >= 500 || err.status === 429) throw err;
        switchToBatch(err.message);
        results = await client.batchGet(version!, urls);
      }
    } else {
      results = await client.batchGet(version!, urls);
    }
    group.forEach((name, i) => {
      const r = results[i]!;
      if (r.status >= 200 && r.status < 300 && r.body && Array.isArray(r.body.fields)) {
        describes.set(name, r.body);
      } else {
        const reason = Array.isArray(r.body) && r.body[0]?.message ? r.body[0].message : `status ${r.status}`;
        warnings.push(`Could not describe ${name} (${reason}); it is listed without fields.`);
      }
    });
    done += group.length;
    progress(done, names.length, 'describe');
  };
  // The first group runs alone so the composite-or-batch decision is made once, before fanning out.
  const groups = chunk(names, DESCRIBES_PER_CALL);
  if (groups.length > 0) await describeGroup(groups[0]!);
  await pool(groups.slice(1), opts.concurrency ?? 4, describeGroup);

  // Sharing defaults, source 1: Tooling EntityDefinition.
  const fromEntityDefinition = new Map<string, { internal: string | null; external: string | null }>();
  const edSelect = 'SELECT QualifiedApiName, InternalSharingModel, ExternalSharingModel FROM EntityDefinition';
  const collect = (records: Json[]) => {
    for (const r of records ?? []) {
      fromEntityDefinition.set(r.QualifiedApiName, {
        internal: r.InternalSharingModel ?? null,
        external: r.ExternalSharingModel ?? null,
      });
    }
  };
  try {
    await pool(chunk(names, NAMES_PER_SHARING_QUERY), opts.concurrency ?? 4, async (group) => {
      const list = group.map((n) => `'${n.replace(/'/g, "\\'")}'`).join(',');
      const page = await client.get(soql(version!, true, `${edSelect} WHERE QualifiedApiName IN (${list})`));
      collect(page.records);
    });
  } catch (err) {
    if (err instanceof SalesforceError && err.status === 401) throw err;
    warnings.push(`Filtered EntityDefinition query failed (${(err as Error).message}); retried without a filter.`);
    try {
      let page = await client.get(soql(version, true, edSelect));
      collect(page.records);
      while (page.nextRecordsUrl) {
        page = await client.get(queryPagePath(page.nextRecordsUrl, version));
        collect(page.records);
      }
      // EntityDefinition does not page reliably, so an unfiltered read can stop short on a large org.
      const missed = names.filter((n) => !fromEntityDefinition.has(n)).length;
      if (missed > 0) warnings.push(`The unfiltered EntityDefinition query did not return ${missed} of ${names.length} objects; their sharing defaults are Unknown unless Organization states them.`);
    } catch (err2) {
      warnings.push(
        `Could not read sharing defaults from Tooling EntityDefinition (${(err2 as Error).message}). ` +
          'The user may lack "View Setup and Configuration". Sharing defaults are Unknown except where Organization states them.',
      );
    }
  }
  progress(names.length, names.length, 'sharing');

  // Sharing defaults, source 2: Organization.Default*Access (internal defaults of core standard objects).
  const orgFields = Object.keys(ORGANIZATION_DEFAULT_FIELDS);
  let organization: Json | null = null;
  try {
    const result = await client.get(soql(version, false, `SELECT Name, IsSandbox, ${orgFields.join(', ')} FROM Organization`));
    organization = (result.records ?? [])[0] ?? null;
  } catch (err) {
    if (err instanceof SalesforceError && err.status === 401) throw err;
    warnings.push(`Could not read Organization.Default*Access (${(err as Error).message}); no cross-check of standard-object sharing defaults.`);
  }
  const fromOrganization = new Map<string, { field: string; raw: string }>();
  if (organization) {
    for (const [field, objectName] of Object.entries(ORGANIZATION_DEFAULT_FIELDS)) {
      if (typeof organization[field] === 'string') fromOrganization.set(objectName, { field, raw: organization[field] });
    }
  }

  // Field-Level Security (FLS) via FieldPermissions.
  const flsByField = new Map<string, Map<string, FlsGrant>>();
  let flsLoaded = false;
  if (opts.includeFls !== false && names.length > 0) {
    const loadedNameLower = new Set(names.map((n) => n.toLowerCase()));
    const flsBaseCols =
      'SELECT Field, SobjectType, PermissionsRead, PermissionsEdit, ParentId, Parent.Name, Parent.Label, Parent.IsOwnedByProfile, Parent.Profile.Name';
    let includeParentType = true;

    // FieldPermissions holds one row per (field, profile or permission set). On a large org that is
    // millions of rows at 2,000 per API call, so the read is capped rather than left to run.
    const maxFlsRows = opts.maxFlsRows ?? 250_000;
    let flsRows = 0;
    const queryAllPages = async (soqlQuery: string): Promise<Json[]> => {
      let pagePath = soql(version!, false, soqlQuery);
      const records: Json[] = [];
      while (pagePath) {
        const page = await client.get(pagePath);
        const rows: Json[] = page.records ?? [];
        flsRows += rows.length;
        if (flsRows > maxFlsRows || (flsRows === maxFlsRows && page.nextRecordsUrl)) {
          throw new Error(
            `the org has more than ${maxFlsRows} FieldPermissions rows; pass --objects to read FLS for a subset, or --no-fls to skip it`,
          );
        }
        records.push(...rows);
        pagePath = page.nextRecordsUrl ? queryPagePath(page.nextRecordsUrl, version!) : '';
      }
      return records;
    };

    const queryFlsChunk = async (whereClause: string): Promise<Json[]> => {
      const cols = includeParentType ? `${flsBaseCols}, Parent.Type` : flsBaseCols;
      try {
        return await queryAllPages(`${cols} FROM FieldPermissions${whereClause}`);
      } catch (err) {
        if (
          includeParentType &&
          err instanceof SalesforceError &&
          err.status === 400 &&
          /Parent\.Type|No such column/i.test(err.message)
        ) {
          includeParentType = false;
          return await queryAllPages(`${flsBaseCols} FROM FieldPermissions${whereClause}`);
        }
        throw err;
      }
    };

    const recordFlsRows = (rows: Json[]) => {
      for (const r of rows) {
        const read = Boolean(r.PermissionsRead);
        const edit = Boolean(r.PermissionsEdit);
        if (!read && !edit) continue;
        const rawField = typeof r.Field === 'string' ? r.Field : '';
        const dot = rawField.indexOf('.');
        const objName = typeof r.SobjectType === 'string' && r.SobjectType ? r.SobjectType : dot >= 0 ? rawField.slice(0, dot) : '';
        const fieldName = dot >= 0 ? rawField.slice(dot + 1) : rawField;
        if (!objName || !fieldName || !loadedNameLower.has(objName.toLowerCase())) continue;

        const isProfile = Boolean(r.Parent?.IsOwnedByProfile);
        const principalType =
          typeof r.Parent?.Type === 'string' ? r.Parent.Type : isProfile ? 'Profile' : null;
        const kind: FlsPrincipalKind = isProfile
          ? 'profile'
          : principalType === 'Group'
            ? 'permissionSetGroup'
            : 'permissionSet';
        const principal: string = isProfile
          ? (r.Parent?.Profile?.Name ?? r.Parent?.Label ?? r.Parent?.Name ?? r.ParentId ?? 'Unknown Profile')
          : (r.Parent?.Name ?? r.Parent?.Label ?? r.ParentId ?? 'Unknown PermissionSet');
        const label = !isProfile && r.Parent?.Label && r.Parent.Label !== principal ? String(r.Parent.Label) : null;

        const fieldKey = `${objName.toLowerCase()}.${fieldName.toLowerCase()}`;
        let grantMap = flsByField.get(fieldKey);
        if (!grantMap) {
          grantMap = new Map();
          flsByField.set(fieldKey, grantMap);
        }
        const grantKey = `${kind}:${principal.toLowerCase()}`;
        const prev = grantMap.get(grantKey);
        if (prev) {
          prev.read = prev.read || read;
          prev.edit = prev.edit || edit;
        } else {
          grantMap.set(grantKey, {
            principal,
            kind,
            ...(label ? { label } : {}),
            ...(principalType ? { principalType } : {}),
            read,
            edit,
            ref: `SOQL FieldPermissions WHERE Field = '${objName}.${fieldName}'`,
          });
        }
      }
    };

    try {
      if (opts.objects && opts.objects.length > 0) {
        // Keep every query scoped. Finish each group against the shared row budget before starting the next.
        for (const group of chunk(names, NAMES_PER_SHARING_QUERY)) {
          const list = group.map((n) => `'${n.replace(/'/g, "\\'")}'`).join(',');
          recordFlsRows(await queryFlsChunk(` WHERE SobjectType IN (${list})`));
        }
      } else {
        recordFlsRows(await queryFlsChunk(''));
      }
      flsLoaded = true;
    } catch (err) {
      if (err instanceof SalesforceError && err.status === 401) throw err;
      warnings.push(
        `Could not read Field-Level Security from FieldPermissions (${(err as Error).message}); field security is marked Unknown.`,
      );
    }
    progress(names.length, names.length, 'fls');
  }

  const objects: SObject[] = names.map((name) => {
    const listing = listed.get(name)!;
    const describe = describes.get(name);
    let kind: ObjectKind = classifyByName(name);
    if (listing.customSetting || describe?.customSetting) kind = 'customSetting';

    const internal: SharingEvidence[] = [];
    const external: SharingEvidence[] = [];
    const org = fromOrganization.get(name);
    if (org) internal.push(evidence('organization', org.raw, `SOQL Organization.${org.field}`));
    const ed = fromEntityDefinition.get(name);
    if (ed?.internal) internal.push(evidence('entityDefinition', ed.internal, `Tooling EntityDefinition.InternalSharingModel WHERE QualifiedApiName = '${name}'`));
    if (ed?.external) external.push(evidence('entityDefinition', ed.external, `Tooling EntityDefinition.ExternalSharingModel WHERE QualifiedApiName = '${name}'`));

    const sharing = emptySharing();
    sharing.internal = reconcile(
      internal,
      ed ? 'EntityDefinition has no internal sharing model for this object; it may not support sharing.' : 'No sharing default could be read for this object.',
    );
    sharing.external = reconcile(external, EXTERNAL_UNKNOWN_NOTE);
    if (sharing.internal.status === 'conflict') warnings.push(`${name}: internal sharing default has conflicting evidence. ${sharing.internal.note}`);

    const fields = describe ? fieldsFromDescribe(name, describe) : [];
    for (const field of fields) {
      if (field.fls?.status === 'notPermissionable') continue;
      if (opts.includeFls === false) {
        field.fls = unknownFls(field.fls?.permissionable ?? null, 'Field-Level Security was skipped (includeFls = false).');
        continue;
      }
      if (!flsLoaded) {
        field.fls = unknownFls(field.fls?.permissionable ?? null, 'FieldPermissions could not be read from the org.');
        continue;
      }
      const direct = flsByField.get(`${name.toLowerCase()}.${field.apiName.toLowerCase()}`);
      if (direct && direct.size > 0) {
        field.fls = {
          permissionable: field.fls?.permissionable ?? true,
          status: 'declared',
          grants: [...direct.values()],
        };
        continue;
      }
      if (field.compoundFieldName) {
        const parentMap = flsByField.get(`${name.toLowerCase()}.${field.compoundFieldName.toLowerCase()}`);
        if (parentMap && parentMap.size > 0) {
          field.fls = {
            permissionable: field.fls?.permissionable ?? true,
            status: 'declared',
            inheritedFrom: field.compoundFieldName,
            note: `Field-level security is inherited from compound field ${name}.${field.compoundFieldName}.`,
            grants: [...parentMap.values()].map((g) => ({ ...g })),
          };
          continue;
        }
      }
      field.fls = {
        permissionable: field.fls?.permissionable ?? true,
        status: 'declared',
        grants: [],
      };
    }

    const recordTypes =
      Array.isArray(describe?.recordTypeInfos) && describe.recordTypeInfos.length > 0
        ? (describe.recordTypeInfos as Json[]).map((rt) => ({
            developerName: String(rt.developerName ?? rt.name ?? 'Master'),
            name: String(rt.name ?? rt.developerName ?? 'Master'),
            recordTypeId: typeof rt.recordTypeId === 'string' ? rt.recordTypeId : null,
            active: rt.active !== false,
            defaultRecordTypeMapping: Boolean(rt.defaultRecordTypeMapping),
            master: Boolean(rt.master),
          }))
        : undefined;

    const capabilities =
      describe && typeof describe.queryable === 'boolean'
        ? {
            queryable: Boolean(describe.queryable),
            createable: Boolean(describe.createable),
            updateable: Boolean(describe.updateable),
            deletable: Boolean(describe.deletable),
            searchable: Boolean(describe.searchable),
            triggerable: Boolean(describe.triggerable),
            feedEnabled: Boolean(describe.feedEnabled),
          }
        : undefined;

    return {
      apiName: name,
      label: describe?.label ?? listing.label ?? null,
      kind,
      custom: Boolean(listing.custom),
      namespace: namespaceOf(name),
      keyPrefix: describe?.keyPrefix ?? listing.keyPrefix ?? null,
      description: null,
      stub: false,
      fieldsLoaded: Boolean(describe),
      sharing,
      ...(recordTypes ? { recordTypes } : {}),
      ...(capabilities ? { capabilities } : {}),
      fields,
    };
  });

  const model: OrgModel = {
    schemaVersion: SCHEMA_VERSION,
    source: {
      type: opts.synthetic ? 'demo' : 'live',
      label: opts.label ?? organization?.Name ?? new URL(client.origin).hostname,
      capturedAt: new Date().toISOString(),
      location: client.origin,
      apiVersion: version,
      synthetic: Boolean(opts.synthetic),
    },
    objects,
    relationships: [],
    warnings,
  };
  model.relationships = buildRelationships(model.objects, warnings);

  // Parent describes name the related list for each child field and say whether deletes cascade.
  const childInfo = new Map<string, { name: string | null; cascade: boolean }>();
  for (const [parent, describe] of describes) {
    for (const c of (describe.childRelationships ?? []) as Json[]) {
      childInfo.set(`${c.childSObject}.${c.field}>${parent}`, { name: c.relationshipName ?? null, cascade: Boolean(c.cascadeDelete) });
    }
  }
  const fieldOf = new Map(model.objects.flatMap((o) => o.fields.map((f) => [`${o.apiName}.${f.apiName}`, f] as const)));
  for (const r of model.relationships) {
    const info = childInfo.get(`${r.from}.${r.field}>${r.to}`);
    if (!info) continue;
    r.childRelationshipName = info.name;
    if (info.cascade) {
      r.cascadeDelete = true;
      const field = fieldOf.get(`${r.from}.${r.field}`);
      // For a polymorphic field the flag is per target, so only the edge carries it.
      if (field && !r.polymorphic) field.cascadeDelete = true;
    }
    if (info.name && !r.polymorphic) {
      const field = fieldOf.get(`${r.from}.${r.field}`);
      if (field) field.childRelationshipName = info.name;
    }
  }

  resolveControlledBy(model);
  // The demo answers from invented data in memory, so it made no API calls worth counting.
  warnings.push(
    `${opts.synthetic ? '' : `Read with ${client.callCount()} API call(s). `}Standard-object lookups are reported as "lookup" even where Salesforce cascades deletes; check the cascadeDelete flag.`,
  );
  return sortModel(model);
}
