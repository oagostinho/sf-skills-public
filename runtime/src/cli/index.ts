#!/usr/bin/env node
// sf-model: headless Salesforce data-model CLI behind the sf-model-* agent skills.
// Read-only against Salesforce. Every invocation loads its own model (demo, sfdx, snapshot or live);
// use `snapshot` once for a live org and `--source snapshot` afterwards.
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addNote, autoSuggestLayers, deleteLayer, deleteNote, deleteTag, upsertLayer, upsertTag, validateHexColor } from '../core/annotations.ts';
import { analyzeDependencies, topologicalOrder } from '../core/dependencies.ts';
import { diffModels, formatDiffMarkdown } from '../core/diff.ts';
import { generateDataDictionary } from '../core/dictionary.ts';
import type { SchemaExportFormat } from '../core/export.ts';
import { exportSchema, isDirectoryOutput, writeSfdxXmlTree } from '../core/export.ts';
import { flsReport, getFieldSecurity } from '../core/fls.ts';
import { loadDemo } from '../core/ingest/demo.ts';
import type { FetchLike } from '../core/ingest/live.ts';
import { loadLive, normaliseApiVersion } from '../core/ingest/live.ts';
import { loadMetadata } from '../core/ingest/metadata.ts';
import type { FlsPrincipalKind, ObjectKind, OrgModel, RelationshipKind, SharingLevel } from '../core/model.ts';
import { ModelIndex, lookupKeyPrefix, neighbourhood, sharingReport } from '../core/query.ts';
import { buildSoql } from '../core/soql.ts';
import { loadSnapshot, saveSnapshot } from '../core/store.ts';
import { toSvgDiagram } from '../core/svg.ts';
import type { ValidationSeverity } from '../core/validate.ts';
import { ALL_VALIDATION_RULES, validateModel } from '../core/validate.ts';
import { describeObjectView, diagramView, findFieldsView, listObjectsView, relationshipsView, resolveDiagramSeeds, sharingView, summaryView } from '../core/views.ts';
import { assertReadOnlySoql, assertReadOnlySosl, executeSoql, executeSosl, inspectOrg, restGet, validateRestGetPath } from '../core/workbench.ts';
import type { OrgCredentials } from '../sf-auth.ts';
import { sfOrgDisplay } from '../sf-auth.ts';

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Record<string, string | undefined>;
  resolveOrg?: (targetOrg: string) => Promise<OrgCredentials>;
  loadLiveModel?: typeof loadLive;
  /** Replaceable in tests; used by every live call (model load and workbench commands). */
  fetch?: FetchLike;
}

const HELP_TEXT = `sf-model: headless Salesforce data model analysis CLI (read-only against Salesforce)

Usage:
  node sf-model.mjs <command> [options]

Load / inspect
  summary          Counts, source and warnings of a loaded source
  snapshot         Write the model to a JSON file (--output file); reload with --source snapshot
  objects          List objects (--search, --kinds, --namespace, --internal-sharing, --layer, --tag, --limit, --offset)
  describe         One object: fields, sharing with evidence, FLS summary (--object, --fields, --field-search)
  relationships    Parents and children of an object (--object, --direction, --kinds, --hide-audit)
  find-fields      Search field names/labels across objects (--query)
  key-prefix       Resolve a 3-char key prefix or 15/18-char Record ID (--prefix)
  diagram          Mermaid ER diagram (--objects/--layer/--tag, --depth, --max-objects, --fields)

Sharing / security
  sharing          Internal and external OWD with evidence (--objects)
  sharing-report   OWD counts, conflicts, unknown external defaults, Controlled by Parent chains
  fls              Field-Level Security per field, or an org-wide audit with --report

Quality / change
  validate         Run SF001-SF015; exits 2 when --fail-on <error|warning|info|never> is met (default error)
  diff             Compare two models (--base-* vs --target-*)
  dependencies     Upstream dependencies, downstream references, blast radius, topological order
  annotate         Layers, tags, notes (--action ...); writes a snapshot with --save

Exports
  export-dict      HTML or Markdown Data Dictionary
  export-svg       Self-contained SVG ER diagram
  export-schema    PostgreSQL SQL, DBML, or SFDX Metadata XML (sfdx-xml: --output <new-dir>/ writes source-format files)

Live org workbench (GET-only; needs --target-org, SF_INSTANCE_URL + SF_ACCESS_TOKEN, or SF_TARGET_ORG)
  soql-build       Build an FLS-aware SOQL SELECT from the model (no org call)
  soql-run         Run a read-only SELECT (--query, --explain, --include-deleted, --max-rows)
  sosl-run         Run a read-only FIND {...} search (--query, --max-records)
  org-inspect      /limits utilisation and Organization metadata (--limit-filter, --top-limits)
  rest-get         GET a read-only resource on the /services/data/ allowlist (--rest-path, --max-response-chars)

Common source flags (a flag that the command or the chosen source does not read is an error):
  --source <demo|sfdx|snapshot|live>   Source type. Without it the invented demo org is loaded (with a
                                       note on stderr), and --path / --target-org / --api-version are refused
  --path <dir|file>                    Path for sfdx or snapshot
  --target-org <alias|username>        Salesforce CLI org for live and the workbench commands
  --objects <Obj1,Obj2,...>            Comma-separated object API names
  --include-system                     Include Share/History/Feed/ChangeEvent objects
  --no-fls                             Live/demo: do not read FieldPermissions
  --api-version <62.0>                 Live and workbench except rest-get: API version (default: newest the org offers)
  --label <name>                       Display name for the model
  --output <file>                      Write output to file instead of stdout
`;

const VALUE_FLAGS = new Set([
  'source', 'path', 'target-org', 'objects', 'output', 'format', 'fail-on',
  'min-severity', 'rules', 'base-source', 'base-path', 'base-org',
  'target-source', 'target-path', 'kinds', 'namespace', 'object',
  'max-depth', 'depth', 'max-objects', 'fields', 'max-fields', 'theme',
  'schema', 'title', 'field', 'principal', 'principal-kind', 'access',
  'field-mode', 'parents', 'children', 'for-principal', 'where', 'order-by', 'limit', 'prefix',
  'layer', 'tag',
  'api-version', 'label', 'search', 'internal-sharing', 'offset', 'direction', 'field-search', 'query',
  'action', 'name', 'description', 'color', 'mode', 'id', 'body', 'target-object', 'save',
  'max-rows', 'max-records', 'limit-filter', 'top-limits', 'rest-path', 'max-response-chars',
]);

// Every flag must be known: an unrecognised one used to be read as a boolean and ignored, so a
// typo such as --fail-on-warning or --include-stub changed nothing and said nothing.
const BOOLEAN_FLAGS = new Set([
  'help', 'include-system', 'include-stubs', 'ignore-audit', 'ignore-meta', 'no-sharing', 'hide-audit',
  'topo', 'topological-order', 'no-indirect', 'report', 'include-mermaid', 'include-fls-details',
  'include-audit', 'no-legend',
  'no-fls', 'no-picklists', 'include-fls-grants', 'explain', 'include-deleted', 'no-apply',
]);

const SOURCES = ['demo', 'sfdx', 'snapshot', 'live'] as const;
type SourceType = (typeof SOURCES)[number];

/** Flags every command takes. */
const COMMON_FLAGS = ['help', 'output'] as const;

/** Source flags, by the source that reads them. A flag the chosen source does not read is an error. */
const SOURCE_FLAGS: Record<SourceType, readonly string[]> = {
  demo: ['source', 'include-system', 'no-fls', 'label'],
  sfdx: ['source', 'path', 'label'],
  snapshot: ['source', 'path', 'label'],
  live: ['source', 'target-org', 'objects', 'include-system', 'no-fls', 'api-version', 'label'],
};
const ALL_SOURCE_FLAGS = [...new Set(Object.values(SOURCE_FLAGS).flat())];

/** The flags of each command that loads a model, on top of the source flags and COMMON_FLAGS. */
const MODEL_COMMAND_FLAGS = new Map<string, readonly string[]>([
  ['summary', []],
  ['snapshot', []],
  ['objects', ['search', 'kinds', 'namespace', 'internal-sharing', 'layer', 'tag', 'include-stubs', 'limit', 'offset']],
  ['describe', ['object', 'fields', 'field-search', 'include-fls-grants', 'no-picklists']],
  ['relationships', ['object', 'direction', 'kinds', 'hide-audit', 'limit']],
  ['find-fields', ['query', 'limit']],
  ['key-prefix', ['prefix', 'object']],
  ['diagram', ['objects', 'layer', 'tag', 'depth', 'max-objects', 'fields', 'kinds', 'include-audit']],
  ['sharing', ['objects']],
  ['sharing-report', []],
  ['fls', ['object', 'field', 'fields', 'principal', 'principal-kind', 'access', 'report', 'objects', 'kinds', 'include-system']],
  ['validate', ['fail-on', 'min-severity', 'rules', 'objects', 'include-system']],
  ['dependencies', ['object', 'max-depth', 'no-indirect', 'hide-audit', 'kinds', 'topo', 'topological-order', 'objects']],
  ['annotate', ['action', 'name', 'description', 'color', 'mode', 'id', 'title', 'body', 'target-object', 'layer', 'objects', 'save', 'no-apply']],
  ['soql-build', ['object', 'fields', 'field', 'field-mode', 'parents', 'children', 'for-principal', 'principal', 'where', 'order-by', 'limit']],
  ['export-dict', ['format', 'objects', 'kinds', 'namespace', 'layer', 'tag', 'include-stubs', 'include-fls-details', 'include-system', 'include-mermaid', 'title']],
  ['export-svg', ['objects', 'layer', 'tag', 'depth', 'max-objects', 'max-fields', 'fields', 'kinds', 'include-audit', 'no-sharing', 'no-legend', 'theme']],
  ['export-schema', ['format', 'objects', 'kinds', 'namespace', 'layer', 'tag', 'include-stubs', 'include-system', 'schema']],
]);

/** Live workbench commands: they call the org directly and load no model. */
const WORKBENCH_COMMAND_FLAGS = new Map<string, readonly string[]>([
  ['soql-run', ['target-org', 'api-version', 'query', 'explain', 'include-deleted', 'max-rows']],
  ['sosl-run', ['target-org', 'api-version', 'query', 'max-records']],
  ['org-inspect', ['target-org', 'api-version', 'limit-filter', 'top-limits']],
  ['rest-get', ['target-org', 'rest-path', 'max-response-chars']], // the API version is in --rest-path
]);

const DIFF_FLAGS = [
  'base-source', 'base-path', 'base-org', 'target-source', 'target-path', 'target-org', 'api-version', 'format',
  'objects', 'kinds', 'namespace', 'include-stubs', 'include-system', 'ignore-audit', 'ignore-meta', 'no-sharing', 'no-fls',
] as const;

const flagList = (names: Iterable<string>): string =>
  [...new Set(names)].filter((n) => !(COMMON_FLAGS as readonly string[]).includes(n)).map((n) => `--${n}`).join(', ');

/** One sentence listing what a command accepts, for error messages. Empty for an unknown command. */
function commandFlagsText(command: string): string {
  const model = MODEL_COMMAND_FLAGS.get(command);
  if (model) {
    const own = model.length > 0 ? flagList(model) : 'no flags of its own';
    // --objects and --include-system are also source flags; name each flag once.
    const source = ALL_SOURCE_FLAGS.filter((n) => !model.includes(n));
    return `"${command}" takes ${own}, plus --output and the source flags ${flagList(source)} (see "help").`;
  }
  const own = command === 'diff' ? DIFF_FLAGS : WORKBENCH_COMMAND_FLAGS.get(command);
  return own ? `"${command}" takes ${flagList(own)} and --output.` : '';
}

function notAFlagOf(command: string, name: string, own: readonly string[]): Error {
  const close = own.filter((c) => c !== name && (c.includes(name) || name.includes(c)));
  const hint = close.length > 0 ? ` (did you mean ${flagList(close)}?)` : '';
  return new Error(`--${name} is not a flag of "${command}"${hint}. ${commandFlagsText(command)}`);
}

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | boolean> } {
  const flags = new Map<string, string | boolean>();
  const known = (name: string) => VALUE_FLAGS.has(name) || BOOLEAN_FLAGS.has(name);
  let command = 'help';
  let i = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    command = argv[0];
    i = 1;
  }
  const set = (name: string, value: string | boolean) => {
    // A repeated flag would otherwise keep only its last value and drop the others without a word.
    if (flags.has(name) && name !== 'help') throw new Error(`Flag --${name} is given more than once.`);
    if (typeof value === 'string' && !value.trim() && ['target-org', 'base-org', 'principal', 'for-principal'].includes(name)) {
      throw new Error(`Flag --${name} requires a non-empty value.`);
    }
    flags.set(name, value);
  };
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      flags.set('help', true);
      i++;
      continue;
    }
    if (!arg.startsWith('-')) {
      throw new Error(`Unexpected positional argument "${arg}". Options are written --name value.`);
    }
    if (!arg.startsWith('--')) {
      throw new Error(`Unknown flag ${arg}: flags start with "--". ${commandFlagsText(command)}`.trimEnd());
    }
    const eq = arg.indexOf('=');
    const name = eq !== -1 ? arg.slice(2, eq) : arg.slice(2);
    if (!known(name)) {
      const listed = commandFlagsText(command);
      throw new Error(`Unknown flag --${name}. ${listed || 'Run "help" for usage.'}`);
    }
    if (eq !== -1) {
      set(name, arg.slice(eq + 1));
      i++;
    } else if (VALUE_FLAGS.has(name)) {
      const next = argv[i + 1];
      // "--object --fields all" would otherwise read "--fields" as the object name.
      const nextName = next?.startsWith('--') ? next.slice(2).split('=')[0]! : undefined;
      if (next === undefined || next === '-h' || (nextName !== undefined && (known(nextName) || nextName === 'help'))) {
        throw new Error(`Flag --${name} requires a value.`);
      }
      set(name, next);
      i += 2;
    } else {
      set(name, true);
      i++;
    }
  }
  return { command, flags };
}

const strFlag = (flags: Map<string, string | boolean>, name: string): string | undefined => {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
};

const boolFlag = (flags: Map<string, string | boolean>, name: string, fallback = false): boolean => {
  const v = flags.get(name);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v !== 'false';
  return fallback;
};

const csvFlag = (flags: Map<string, string | boolean>, name: string): string[] | undefined => {
  const s = strFlag(flags, name);
  if (!s) return undefined;
  return s.split(',').map((x) => x.trim()).filter(Boolean);
};

/** The allowed spelling of a value, matched exactly first and then ignoring case (sf001 -> SF001). */
const canonical = <T extends string>(value: string, allowed: readonly T[]): T | undefined =>
  allowed.find((a) => a === value) ?? allowed.find((a) => a.toLowerCase() === value.toLowerCase());

/** A flag whose value must be one of a fixed set; anything else is an error, not a silent default. */
function enumFlag<T extends string>(flags: Map<string, string | boolean>, name: string, allowed: readonly T[], fallback: T): T {
  const v = strFlag(flags, name);
  if (v === undefined) return fallback;
  const match = canonical(v, allowed);
  if (match === undefined) {
    throw new Error(`Invalid --${name} "${v}". Expected one of: ${allowed.join(', ')}.`);
  }
  return match;
}

function csvEnumFlag<T extends string>(flags: Map<string, string | boolean>, name: string, allowed: readonly T[]): T[] | undefined {
  const values = csvFlag(flags, name);
  if (!values) return undefined;
  const bad = values.filter((v) => canonical(v, allowed) === undefined);
  if (bad.length > 0) throw new Error(`Invalid --${name} value(s) ${bad.join(', ')}. Expected: ${allowed.join(', ')}.`);
  return values.map((v) => canonical(v, allowed)!);
}

function intFlag(flags: Map<string, string | boolean>, name: string, min: number, max: number): number | undefined {
  const v = strFlag(flags, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid --${name} "${v}". Expected an integer between ${min} and ${max}.`);
  }
  return n;
}

const OBJECT_KINDS = ['standard', 'custom', 'customSetting', 'customMetadata', 'platformEvent', 'externalObject', 'bigObject', 'system'] as const satisfies readonly ObjectKind[];
const RELATIONSHIP_KINDS = ['lookup', 'masterDetail', 'hierarchy', 'externalLookup', 'indirectLookup'] as const satisfies readonly RelationshipKind[];
const SEVERITIES = ['error', 'warning', 'info'] as const satisfies readonly ValidationSeverity[];
const SHARING_LEVELS = [
  'Private', 'Read', 'ReadWrite', 'ReadWriteTransfer', 'FullAccess', 'ReadSelect', 'ControlledByParent', 'ControlledByCampaign',
  'ControlledByLeadOrContact', 'HideDetails', 'HideDetailsInsert', 'ShowDetails', 'ShowDetailsInsert', 'AllowEdits', 'Unknown',
] as const satisfies readonly SharingLevel[];
const ANNOTATE_ACTIONS = ['list', 'set-layer', 'delete-layer', 'set-tag', 'delete-tag', 'add-note', 'delete-note', 'auto-layer'] as const;
const PRINCIPAL_KINDS = ['profile', 'permissionSet', 'permissionSetGroup'] as const satisfies readonly FlsPrincipalKind[];

/** '' for the one source of most commands; 'base-' or 'target-' for a side of "diff". */
type FlagPrefix = '' | 'base-' | 'target-';
const pathFlagOf = (prefix: FlagPrefix) => `${prefix}path`;
const orgFlagOf = (prefix: FlagPrefix) => (prefix === '' ? 'target-org' : `${prefix}org`);

interface SourceSpec {
  source: SourceType;
  /** Names the flags in error messages, so a diff side says --base-path rather than --path. */
  flagPrefix?: FlagPrefix;
  path?: string;
  targetOrg?: string;
  objects?: string[];
  includeSystem?: boolean;
  includeFls?: boolean;
  apiVersion?: string;
  label?: string;
}

/**
 * Credentials from a Salesforce CLI login (--target-org, else SF_TARGET_ORG) or SF_INSTANCE_URL +
 * SF_ACCESS_TOKEN; never from flags. The explicit flag wins, then the token pair, then SF_TARGET_ORG.
 */
async function resolveCredentials(targetOrg: string | undefined, io: ResolvedIo, orgFlag = 'target-org'): Promise<OrgCredentials> {
  if (targetOrg) return await io.resolveOrg(targetOrg);
  if (io.env.SF_INSTANCE_URL && io.env.SF_ACCESS_TOKEN) {
    return { instanceUrl: io.env.SF_INSTANCE_URL, accessToken: io.env.SF_ACCESS_TOKEN };
  }
  if (io.env.SF_INSTANCE_URL || io.env.SF_ACCESS_TOKEN) {
    throw new Error(`Set both SF_INSTANCE_URL and SF_ACCESS_TOKEN, or pass --${orgFlag} to select a Salesforce CLI org.`);
  }
  if (io.env.SF_TARGET_ORG) return await io.resolveOrg(io.env.SF_TARGET_ORG);
  throw new Error(
    `No Salesforce credentials. Pass --${orgFlag} (a Salesforce CLI org alias), or set SF_INSTANCE_URL and SF_ACCESS_TOKEN, or set SF_TARGET_ORG to a Salesforce CLI org alias.`,
  );
}

type ResolvedIo = Required<Omit<CliIo, 'fetch'>> & Pick<CliIo, 'fetch'>;

const DEMO_NOTE = 'the invented demo org (not your data)';

/**
 * A path or org given without its --source used to load the demo instead and ignore them, so a
 * "snapshot of my org" or a CI validate run silently worked on invented data. Name the missing flag.
 */
function missingSourceError(flags: Map<string, string | boolean>, prefix: FlagPrefix): Error | undefined {
  const sourceFlag = `${prefix}source`;
  const pathFlag = pathFlagOf(prefix);
  const orgFlag = orgFlagOf(prefix);
  const p = strFlag(flags, pathFlag);
  if (p !== undefined) {
    const sfdx = `--${sourceFlag} sfdx (an SFDX project, Metadata API folder or zip)`;
    const snapshot = `--${sourceFlag} snapshot (a .json file written by "snapshot")`;
    const options = /\.json$/i.test(p) ? `${snapshot} or ${sfdx}` : `${sfdx} or ${snapshot}`;
    return new Error(`--${pathFlag} is given without --${sourceFlag}, which would load ${DEMO_NOTE} and ignore the path. Add ${options}.`);
  }
  if (flags.has(orgFlag)) {
    return new Error(`--${orgFlag} is given without --${sourceFlag}, which would load ${DEMO_NOTE} and ignore the org. Add --${sourceFlag} live.`);
  }
  if (prefix === '' && flags.has('api-version')) {
    return new Error(`--api-version is given without --source, which would load ${DEMO_NOTE}. Add --source live.`);
  }
  return undefined;
}

/** Check each source, including both sides of a diff, before loading either one. */
function checkSourceInputs(source: SourceType, flags: Map<string, string | boolean>, prefix: FlagPrefix): void {
  if ((source === 'sfdx' || source === 'snapshot') && !strFlag(flags, pathFlagOf(prefix))) {
    throw new Error(`--${prefix}source ${source} requires --${pathFlagOf(prefix)}.`);
  }
  if (source === 'live') {
    normaliseApiVersion(strFlag(flags, 'api-version'));
    if (flags.has('objects') && !csvFlag(flags, 'objects')?.length) {
      throw new Error('For a live source, --objects requires at least one object API name.');
    }
  }
}

/**
 * Resolves --source for a model command and checks every flag against what that command and that
 * source read: a flag nobody reads is an error, never silently ignored.
 */
function checkModelCommandFlags(command: string, flags: Map<string, string | boolean>): { source: SourceType; implicitDemo: boolean; sourceFlags: Set<string> } {
  const own = MODEL_COMMAND_FLAGS.get(command)!;
  const implicitDemo = !flags.has('source');
  if (implicitDemo) {
    const missing = missingSourceError(flags, '');
    if (missing) throw missing;
  }
  const source = enumFlag(flags, 'source', SOURCES, 'demo');
  const sourceFlags = new Set(SOURCE_FLAGS[source]);
  const allowed = new Set<string>([...COMMON_FLAGS, ...sourceFlags, ...own]);
  for (const name of flags.keys()) {
    if (allowed.has(name)) continue;
    const readers = SOURCES.filter((s) => SOURCE_FLAGS[s].includes(name));
    if (readers.length > 0) {
      throw new Error(`--${name} is not used by "${command}" with --source ${source}; it is read by --source ${readers.join(' and ')}.`);
    }
    throw notAFlagOf(command, name, own);
  }
  checkSourceInputs(source, flags, '');
  return { source, implicitDemo, sourceFlags };
}

/** Rejects flags that the command accepts in general but not in the mode it runs in. */
function rejectUnused(flags: Map<string, string | boolean>, names: readonly string[], sourceFlags: Set<string>, reason: string): void {
  const bad = names.filter((n) => flags.has(n) && !sourceFlags.has(n));
  if (bad.length > 0) throw new Error(`${flagList(bad)} ${bad.length === 1 ? 'is' : 'are'} not used ${reason}.`);
}

async function loadFromSpec(spec: SourceSpec, io: ResolvedIo): Promise<ModelIndex> {
  const prefix = spec.flagPrefix ?? '';
  let model: OrgModel;
  if (spec.source === 'demo') {
    model = await loadDemo({ includeSystem: spec.includeSystem, includeFls: spec.includeFls });
  } else if (spec.source === 'sfdx') {
    if (!spec.path) throw new Error(`Source "sfdx" requires --${pathFlagOf(prefix)}.`);
    model = await loadMetadata(spec.path, spec.label);
  } else if (spec.source === 'snapshot') {
    if (!spec.path) throw new Error(`Source "snapshot" requires --${pathFlagOf(prefix)}.`);
    model = await loadSnapshot(spec.path);
  } else if (spec.source === 'live') {
    const creds = await resolveCredentials(spec.targetOrg, io, orgFlagOf(prefix));
    model = await io.loadLiveModel({
      ...creds,
      objects: spec.objects,
      includeSystem: spec.includeSystem,
      includeFls: spec.includeFls,
      apiVersion: spec.apiVersion,
      label: spec.label,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
  } else {
    throw new Error(`Unknown source "${spec.source}". Expected demo, sfdx, snapshot, or live.`);
  }
  if (spec.label) model.source.label = spec.label;
  return new ModelIndex(model);
}

async function statIfPresent(file: string) {
  try {
    return await stat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * A file named by --output or --save is written only after the model is loaded or the org is called,
 * so a missing folder is reported first, not as a raw ENOENT after a full live load.
 */
async function assertWritableFile(file: string, flag: string): Promise<void> {
  const target = path.resolve(file);
  if ((await statIfPresent(target))?.isDirectory()) {
    throw new Error(`--${flag} ${file} is a directory; name a file.`);
  }
  const parent = path.dirname(target);
  const dirStat = await statIfPresent(parent);
  if (!dirStat?.isDirectory()) {
    throw new Error(`Directory "${parent}" ${dirStat ? 'is not a directory' : 'does not exist'}; create it or choose another --${flag}.`);
  }
}

const ANNOTATION_OUTPUT_CONFLICT = 'Use separate files for the --save snapshot and the --output annotation report.';

async function assertDifferentFiles(first: string | undefined, second: string | undefined, message: string): Promise<void> {
  if (!first || !second) return;
  const [a, b] = await Promise.all([statIfPresent(first), statIfPresent(second)]);
  if (path.relative(first, second) === '' || (a && b && a.dev === b.dev && a.ino === b.ino)) {
    throw new Error(message);
  }
}

/** The same check as writeSfdxXmlTree, made before the model is loaded. */
async function assertEmptyOrNewFolder(dir: string): Promise<void> {
  const root = path.resolve(dir);
  const existing = await statIfPresent(root);
  if (existing && !existing.isDirectory()) throw new Error(`${root} exists and is not a directory.`);
  if (existing && (await readdir(root)).length > 0) {
    throw new Error(`${root} is not empty. Write the sfdx-xml files into a new or empty directory, so no existing metadata is overwritten.`);
  }
}

async function emitOutput(text: string, outPath: string | undefined, stdout: (s: string) => void): Promise<void> {
  if (outPath) {
    await writeFile(path.resolve(outPath), text, { encoding: 'utf8', mode: 0o600 });
  } else {
    stdout(text.endsWith('\n') ? text : `${text}\n`);
  }
}

export async function runCli(argv: string[], ioInput: CliIo = {}): Promise<number> {
  const io: ResolvedIo = {
    stdout: ioInput.stdout ?? ((s) => process.stdout.write(s)),
    stderr: ioInput.stderr ?? ((s) => process.stderr.write(s)),
    env: ioInput.env ?? process.env,
    resolveOrg: ioInput.resolveOrg ?? ((org) => sfOrgDisplay(org)),
    loadLiveModel: ioInput.loadLiveModel ?? loadLive,
    ...(ioInput.fetch ? { fetch: ioInput.fetch } : {}),
  };

  try {
    const { command, flags } = parseArgs(argv);
    if (command === 'help' || boolFlag(flags, 'help')) {
      io.stdout(HELP_TEXT);
      return 0;
    }

    const outPath = strFlag(flags, 'output');
    const includeSystem = boolFlag(flags, 'include-system');
    const objects = csvFlag(flags, 'objects');

    if (command === 'diff') {
      const stray = ['source', 'path'].filter((f) => flags.has(f));
      if (stray.length > 0) {
        throw new Error(`"diff" does not take --${stray.join(' / --')}. Name both sides with --base-source/--base-path and --target-source/--target-path.`);
      }
      for (const name of flags.keys()) {
        if (!(DIFF_FLAGS as readonly string[]).includes(name) && !(COMMON_FLAGS as readonly string[]).includes(name)) {
          throw notAFlagOf('diff', name, DIFF_FLAGS);
        }
      }
      // Each side: a path or org without its --*-source is an error, not a silent demo side.
      const sides: Record<'base' | 'target', SourceType> = { base: 'demo', target: 'demo' };
      for (const side of ['base', 'target'] as const) {
        const prefix: FlagPrefix = `${side}-`;
        if (!flags.has(`${side}-source`)) {
          const missing = missingSourceError(flags, prefix);
          if (missing) throw missing;
          continue;
        }
        const source = enumFlag(flags, `${side}-source`, SOURCES, 'demo');
        for (const [flag, readBy] of [[pathFlagOf(prefix), ['sfdx', 'snapshot']], [orgFlagOf(prefix), ['live']]] as const) {
          if (flags.has(flag) && !(readBy as readonly string[]).includes(source)) {
            throw new Error(`--${flag} is not used with --${side}-source ${source}; it is read by --${side}-source ${readBy.join(' and ')}.`);
          }
        }
        checkSourceInputs(source, flags, prefix);
        sides[side] = source;
      }
      if (!flags.has('base-source') && !flags.has('target-source')) {
        throw new Error('"diff" needs --base-source and/or --target-source; with neither it would compare the demo model with itself.');
      }
      if (flags.has('api-version') && sides.base !== 'live' && sides.target !== 'live') {
        throw new Error('--api-version is used only by a live side (--base-source live or --target-source live).');
      }
      const diffFormat = enumFlag(flags, 'format', ['json', 'markdown'] as const, 'json');
      const diffOptions = {
        objects,
        kinds: csvEnumFlag(flags, 'kinds', OBJECT_KINDS),
        namespace: strFlag(flags, 'namespace'),
        includeStubs: boolFlag(flags, 'include-stubs'),
        includeSystem,
        ignoreAuditFields: boolFlag(flags, 'ignore-audit'),
        ignoreLabelsAndDescriptions: boolFlag(flags, 'ignore-meta'),
        includeSharing: !boolFlag(flags, 'no-sharing'),
        includeFls: !boolFlag(flags, 'no-fls'),
      };
      if (outPath) await assertWritableFile(outPath, 'output');
      for (const side of ['base', 'target'] as const) {
        await assertDifferentFiles(strFlag(flags, `${side}-path`), outPath, `Choose an --output file separate from --${side}-path.`);
        if (!flags.has(`${side}-source`)) io.stderr(`No --${side}-source given: the ${side} side is ${DEMO_NOTE}.\n`);
      }
      const baseIndex = await loadFromSpec(
        {
          source: sides.base,
          flagPrefix: 'base-',
          path: strFlag(flags, 'base-path'),
          targetOrg: strFlag(flags, 'base-org'),
          objects,
          includeSystem,
          includeFls: !boolFlag(flags, 'no-fls'),
          apiVersion: strFlag(flags, 'api-version'),
        },
        io,
      );
      const targetIndex = await loadFromSpec(
        {
          source: sides.target,
          flagPrefix: 'target-',
          path: strFlag(flags, 'target-path'),
          targetOrg: strFlag(flags, 'target-org'),
          objects,
          includeSystem,
          includeFls: !boolFlag(flags, 'no-fls'),
          apiVersion: strFlag(flags, 'api-version'),
        },
        io,
      );
      const diff = diffModels(baseIndex, targetIndex, diffOptions);
      const out = diffFormat === 'markdown' ? formatDiffMarkdown(diff) : JSON.stringify(diff, null, 2);
      await emitOutput(out, outPath, io.stdout);
      return 0;
    }

    // Live workbench commands need credentials but no model.
    const workbenchFlags = WORKBENCH_COMMAND_FLAGS.get(command);
    if (workbenchFlags) {
      for (const name of flags.keys()) {
        if (workbenchFlags.includes(name) || (COMMON_FLAGS as readonly string[]).includes(name)) continue;
        if (name === 'source' || name === 'path') {
          throw new Error(`"${command}" calls the org directly and loads no model, so it takes no --${name}. ${commandFlagsText(command)}`);
        }
        throw notAFlagOf(command, name, workbenchFlags);
      }
      // Arguments are checked before credentials are resolved (which can run the Salesforce CLI).
      const apiVersion = normaliseApiVersion(strFlag(flags, 'api-version'));
      let call: (common: OrgCredentials & { fetch?: FetchLike }) => Promise<unknown>;
      if (command === 'soql-run') {
        const query = strFlag(flags, 'query');
        if (!query) throw new Error('Command "soql-run" requires --query "SELECT ...".');
        assertReadOnlySoql(query);
        const opts = {
          apiVersion,
          query,
          explain: boolFlag(flags, 'explain'),
          includeDeleted: boolFlag(flags, 'include-deleted'),
          maxRows: intFlag(flags, 'max-rows', 1, 2000),
        };
        call = (common) => executeSoql({ ...common, ...opts });
      } else if (command === 'sosl-run') {
        const search = strFlag(flags, 'query');
        if (!search) throw new Error('Command "sosl-run" requires --query "FIND {...}".');
        assertReadOnlySosl(search);
        const maxRecords = intFlag(flags, 'max-records', 1, 2000);
        call = (common) => executeSosl({ ...common, apiVersion, search, maxRecords });
      } else if (command === 'org-inspect') {
        const opts = { apiVersion, limitFilter: strFlag(flags, 'limit-filter'), topLimits: intFlag(flags, 'top-limits', 1, 200) };
        call = (common) => inspectOrg({ ...common, ...opts });
      } else {
        const restPath = strFlag(flags, 'rest-path');
        if (!restPath) throw new Error('Command "rest-get" requires --rest-path /services/data/...');
        if (apiVersion !== undefined) {
          throw new Error('rest-get takes the API version from --rest-path (/services/data/vNN.N/...); do not pass --api-version.');
        }
        validateRestGetPath(restPath);
        const maxResponseChars = intFlag(flags, 'max-response-chars', 256, 500_000);
        call = (common) => restGet({ ...common, apiVersion, path: restPath, maxResponseChars });
      }
      if (outPath) await assertWritableFile(outPath, 'output');
      const creds = await resolveCredentials(strFlag(flags, 'target-org'), io);
      const result = await call({ ...creds, ...(io.fetch ? { fetch: io.fetch } : {}) });
      await emitOutput(typeof result === 'string' ? result : JSON.stringify(result, null, 2), outPath, io.stdout);
      return 0;
    }

    if (!MODEL_COMMAND_FLAGS.has(command)) throw new Error(`Unknown command "${command}". Run "help" for usage.`);
    const { source, implicitDemo, sourceFlags } = checkModelCommandFlags(command, flags);
    // Every argument is checked here, before the model is loaded: a live load can be hundreds of calls.
    const runCommand = prepareModelCommand(command, flags, { outPath, objects, includeSystem, sourceFlags, io });
    // export-schema --format sfdx-xml with a folder --output creates the folder (and its parents), but
    // it must be new or empty; that is checked here too, so a live load is not wasted on it.
    const sfdxXmlFolder = command === 'export-schema' && strFlag(flags, 'format')?.toLowerCase() === 'sfdx-xml' && outPath !== undefined && (await isDirectoryOutput(outPath));
    if (outPath && sfdxXmlFolder) await assertEmptyOrNewFolder(outPath);
    if (outPath && !sfdxXmlFolder) await assertWritableFile(outPath, 'output');
    const savePath = strFlag(flags, 'save');
    if (savePath) await assertWritableFile(savePath, 'save');
    await assertDifferentFiles(savePath, outPath, ANNOTATION_OUTPUT_CONFLICT);
    const inputPath = strFlag(flags, 'path');
    if (!(command === 'snapshot' && source === 'snapshot')) {
      await assertDifferentFiles(inputPath, outPath, 'Choose an --output file separate from the --path input.');
    }
    if (source === 'sfdx') await assertDifferentFiles(inputPath, savePath, 'Choose a --save file separate from the --path input.');
    if (source === 'live' && objects && LIVE_OBJECTS_WARN.has(command) && !(command === 'dependencies' && isTopoMode(flags))) {
      io.stderr(
        `Note: with --source live, --objects also limits what is loaded, so "${command}" cannot show neighbours outside ${objects.join(', ')}. ` +
          'To see them, snapshot the org first ("snapshot --source live --output org.model.json") and run it on the snapshot.\n',
      );
    }
    if (source === 'live' && objects && command === 'annotate' && strFlag(flags, 'save')) {
      io.stderr(
        `Note: with --source live, --objects also limits what is loaded, so the snapshot written by --save holds only ${objects.join(', ')}, not the whole org. ` +
          'To annotate a whole org, snapshot it first and annotate the snapshot.\n',
      );
    }
    if (implicitDemo) io.stderr(`No --source given: loaded ${DEMO_NOTE}. Pass --source sfdx, snapshot or live to read your own metadata.\n`);
    const index = await loadFromSpec(
      {
        source,
        path: strFlag(flags, 'path'),
        targetOrg: strFlag(flags, 'target-org'),
        objects: sourceFlags.has('objects') ? objects : undefined,
        includeSystem,
        includeFls: !boolFlag(flags, 'no-fls'),
        apiVersion: strFlag(flags, 'api-version'),
        label: strFlag(flags, 'label'),
      },
      io,
    );
    return await runCommand(index);
  } catch (err) {
    io.stderr(`${(err as Error).message ?? String(err)}\n`);
    return 1;
  }
}

/** Commands whose drawing or analysis follows relationships beyond the objects named in --objects. */
const LIVE_OBJECTS_WARN = new Set(['diagram', 'export-svg', 'dependencies']);
const isTopoMode = (flags: Map<string, string | boolean>) =>
  boolFlag(flags, 'topo') || boolFlag(flags, 'topological-order') || !strFlag(flags, 'object');

interface CommandContext {
  outPath: string | undefined;
  objects: string[] | undefined;
  includeSystem: boolean;
  /** The source flags the chosen source reads; such a flag is never "unused" by a command mode. */
  sourceFlags: Set<string>;
  io: ResolvedIo;
}

/**
 * Checks and parses every flag of a model command, then returns the step that runs it on the loaded
 * model. Nothing here loads the model, so a bad argument fails before any org call.
 */
function prepareModelCommand(command: string, flags: Map<string, string | boolean>, ctx: CommandContext): (index: ModelIndex) => Promise<number> {
  const { outPath, objects, includeSystem, sourceFlags, io } = ctx;
  const emitJson = async (value: unknown) => emitOutput(JSON.stringify(value, null, 2), outPath, io.stdout);
  const oneOf = (a: string, b: string): string | undefined => {
    if (flags.has(a) && flags.has(b)) throw new Error(`Pass --${a} or --${b}, not both.`);
    return strFlag(flags, a) ?? strFlag(flags, b);
  };
  const requireFlag = (name: string): string => {
    const v = strFlag(flags, name);
    if (!v) throw new Error(`Command "${command}" requires --${name}.`);
    return v;
  };

  if (command === 'summary') {
    return async (index) => {
      await emitJson(summaryView(index.model.source.label, index.model));
      return 0;
    };
  }

  if (command === 'snapshot') {
    if (!outPath) throw new Error('Command "snapshot" requires --output <file.json>.');
    return async (index) => {
      const saved = await saveSnapshot(index.model, outPath);
      io.stdout(`${JSON.stringify({ saved, ...summaryView(index.model.source.label, index.model) }, null, 2)}\n`);
      return 0;
    };
  }

  if (command === 'objects') {
    const opts = {
      search: strFlag(flags, 'search'),
      kinds: csvEnumFlag(flags, 'kinds', OBJECT_KINDS),
      namespace: strFlag(flags, 'namespace'),
      internalSharing: csvEnumFlag(flags, 'internal-sharing', SHARING_LEVELS),
      layer: strFlag(flags, 'layer'),
      tag: strFlag(flags, 'tag'),
      includeStubs: boolFlag(flags, 'include-stubs'),
      limit: intFlag(flags, 'limit', 1, 1000),
      offset: intFlag(flags, 'offset', 0, 1_000_000),
    };
    return async (index) => {
      await emitJson(listObjectsView(index, opts));
      return 0;
    };
  }

  if (command === 'describe') {
    const opts = {
      object: requireFlag('object'),
      fields: enumFlag(flags, 'fields', ['all', 'relationships', 'custom', 'none'] as const, 'all'),
      fieldSearch: strFlag(flags, 'field-search'),
      includeFlsGrants: boolFlag(flags, 'include-fls-grants'),
      includePicklistValues: !boolFlag(flags, 'no-picklists'),
    };
    return async (index) => {
      await emitJson(describeObjectView(index, opts));
      return 0;
    };
  }

  if (command === 'relationships') {
    const opts = {
      object: requireFlag('object'),
      direction: enumFlag(flags, 'direction', ['both', 'outgoing', 'incoming'] as const, 'both'),
      kinds: csvEnumFlag(flags, 'kinds', RELATIONSHIP_KINDS),
      hideAudit: boolFlag(flags, 'hide-audit'),
      limit: intFlag(flags, 'limit', 1, 2000),
    };
    return async (index) => {
      await emitJson(relationshipsView(index, opts));
      return 0;
    };
  }

  if (command === 'find-fields') {
    const query = requireFlag('query');
    const limit = intFlag(flags, 'limit', 1, 500);
    return async (index) => {
      await emitJson(findFieldsView(index, query, limit));
      return 0;
    };
  }

  if (command === 'sharing') {
    if (!objects || objects.length === 0) throw new Error('Command "sharing" requires --objects Obj1,Obj2 (use "sharing-report" for the whole model).');
    return async (index) => {
      await emitJson(sharingView(index, objects));
      return 0;
    };
  }

  if (command === 'sharing-report') {
    return async (index) => {
      await emitJson(sharingReport(index));
      return 0;
    };
  }

  if (command === 'diagram') {
    const opts = {
      objects,
      layer: strFlag(flags, 'layer'),
      tag: strFlag(flags, 'tag'),
      depth: intFlag(flags, 'depth', 0, 5),
      maxObjects: intFlag(flags, 'max-objects', 1, 150),
      fields: enumFlag(flags, 'fields', ['none', 'keys', 'all'] as const, 'keys'),
      kinds: csvEnumFlag(flags, 'kinds', RELATIONSHIP_KINDS),
      hideAudit: !boolFlag(flags, 'include-audit'),
    };
    return async (index) => {
      await emitOutput(diagramView(index, opts), outPath, io.stdout);
      return 0;
    };
  }

  if (command === 'annotate') {
    const action = enumFlag(flags, 'action', ANNOTATE_ACTIONS, 'list');
    const used = ANNOTATE_ACTION_FLAGS[action];
    const unused = MODEL_COMMAND_FLAGS.get('annotate')!.filter((f) => f !== 'action' && f !== 'save' && !used.includes(f));
    rejectUnused(flags, unused, sourceFlags, `by --action ${action}${used.length > 0 ? `, which takes ${flagList(used)}` : ''}`);
    const need = (flag: string): string => {
      const value = strFlag(flags, flag);
      if (!value) throw new Error(`--action ${action} requires --${flag}.`);
      return value;
    };
    const savePath = strFlag(flags, 'save');
    const suggestOnly = action === 'auto-layer' && boolFlag(flags, 'no-apply');
    if (action !== 'list' && !suggestOnly && !savePath) {
      throw new Error('Annotations live on the model, and the CLI keeps no session: pass --save <file.json> to write them to a snapshot (the same file as --path to update it in place).');
    }
    const mode = strFlag(flags, 'mode') === undefined ? undefined : enumFlag(flags, 'mode', ['replace', 'add', 'remove'] as const, 'replace');
    const description = strFlag(flags, 'description');
    const color = strFlag(flags, 'color');
    if (color !== undefined) validateHexColor(color); // before the load, not after a full org read
    let apply: (index: ModelIndex) => unknown;
    switch (action) {
      case 'list':
        apply = (index) => index.model.annotations ?? { layers: [], tags: [], notes: [] };
        break;
      case 'set-layer': {
        const name = need('name');
        apply = (index) => upsertLayer(index, { name, description, color, objects, mode });
        break;
      }
      case 'delete-layer': {
        const name = need('name');
        apply = (index) => ({ deleted: deleteLayer(index.model, name) });
        break;
      }
      case 'set-tag': {
        const name = need('name');
        apply = (index) => upsertTag(index, { name, description, color, objects, mode });
        break;
      }
      case 'delete-tag': {
        const name = need('name');
        apply = (index) => ({ deleted: deleteTag(index.model, name) });
        break;
      }
      case 'add-note': {
        const note = { id: strFlag(flags, 'id'), title: strFlag(flags, 'title'), body: need('body'), targetObject: strFlag(flags, 'target-object'), layer: strFlag(flags, 'layer') };
        apply = (index) => addNote(index, note);
        break;
      }
      case 'delete-note': {
        const id = need('id');
        apply = (index) => ({ deleted: deleteNote(index.model, id) });
        break;
      }
      case 'auto-layer':
        apply = (index) => ({ layers: autoSuggestLayers(index, { apply: !suggestOnly }) });
        break;
    }
    return async (index) => {
      const result = apply(index);
      if (savePath) {
        const saved = await saveSnapshot(index.model, savePath);
        // A link to a previously missing snapshot can only be identified by its inode after creation.
        await assertDifferentFiles(saved, outPath, ANNOTATION_OUTPUT_CONFLICT);
        await emitJson({ result, saved });
      } else {
        await emitJson(result);
      }
      return 0;
    };
  }

  if (command === 'validate') {
    const failOn = enumFlag(flags, 'fail-on', ['error', 'warning', 'info', 'never'] as const, 'error');
    const selection = { objects, rules: csvEnumFlag(flags, 'rules', ALL_VALIDATION_RULES), includeSystem };
    const minSeverity = enumFlag(flags, 'min-severity', SEVERITIES, 'info');
    return async (index) => {
      const report = validateModel(index, { ...selection, minSeverity });
      await emitJson(report);
      // The gate looks at every issue, whatever --min-severity hid from the printed report.
      const all = validateModel(index, { ...selection, minSeverity: 'info' }).summary;
      const failing = failOn === 'never' ? 0 : all.errors + (failOn !== 'error' ? all.warnings : 0) + (failOn === 'info' ? all.infos : 0);
      return failing > 0 ? 2 : 0;
    };
  }

  if (command === 'dependencies') {
    const obj = strFlag(flags, 'object');
    const topoFlag = boolFlag(flags, 'topo') || boolFlag(flags, 'topological-order');
    if (topoFlag && obj) throw new Error('Pass --topo or --object, not both: --topo orders the whole model (or --objects), --object analyses one object.');
    const hideAudit = boolFlag(flags, 'hide-audit');
    const kinds = csvEnumFlag(flags, 'kinds', RELATIONSHIP_KINDS);
    if (isTopoMode(flags)) {
      rejectUnused(flags, ['max-depth', 'no-indirect'], sourceFlags, 'by the topological order (--topo, or no --object), only with --object');
      return async (index) => {
        await emitJson(topologicalOrder(index, { objects, kinds, hideAudit }));
        return 0;
      };
    }
    rejectUnused(flags, ['objects'], sourceFlags, 'by "dependencies --object", only with --topo');
    const opts = { includeIndirect: !boolFlag(flags, 'no-indirect'), maxDepth: intFlag(flags, 'max-depth', 1, 10), hideAudit, kinds };
    return async (index) => {
      await emitJson(analyzeDependencies(index, obj!, opts));
      return 0;
    };
  }

  if (command === 'fls') {
    const obj = strFlag(flags, 'object');
    const principal = strFlag(flags, 'principal');
    const principalKind = strFlag(flags, 'principal-kind') === undefined ? undefined : enumFlag(flags, 'principal-kind', PRINCIPAL_KINDS, 'profile');
    if (boolFlag(flags, 'report') || !obj) {
      rejectUnused(flags, ['object', 'field', 'fields', 'access'], sourceFlags, 'by the org-wide audit (--report, or no --object), only with one --object');
      const opts = { objects, kinds: csvEnumFlag(flags, 'kinds', OBJECT_KINDS), principal, principalKind, includeSystem };
      return async (index) => {
        await emitJson(flsReport(index, opts));
        return 0;
      };
    }
    rejectUnused(flags, ['objects', 'kinds', 'include-system'], sourceFlags, 'by "fls --object", only with --report');
    const fieldFlag = oneOf('field', 'fields');
    const fields = fieldFlag?.split(',').map((x) => x.trim()).filter(Boolean);
    const access = enumFlag(flags, 'access', ['any', 'read', 'edit', 'none'] as const, 'any');
    return async (index) => {
      const o = index.object(obj);
      // A misspelt field used to drop out of the result without a word, as if it had no FLS rows.
      const notFound: string[] = [];
      if (fields && !o.stub && o.fieldsLoaded) {
        const names = o.fields.map((f) => f.apiName);
        const known = new Set(names.map((n) => n.toLowerCase()));
        const missing = fields.filter((f) => !known.has(f.toLowerCase()));
        // SFDX and Metadata API sources hold only the fields that were retrieved, usually without the
        // standard ones, so a name they lack is an error only when it is clearly a misspelt field.
        const offline = index.model.source.type === 'sfdx';
        const typos = offline ? missing.filter((m) => closeFieldNames(m, names, false).length > 0) : missing;
        if (typos.length > 0) {
          const hints = typos.map((m) => {
            const close = closeFieldNames(m, names, true);
            return close.length > 0 ? ` (did you mean ${close.join(', ')}?)` : '';
          });
          throw new Error(`Object ${o.apiName} has no field named ${typos.map((m, i) => `"${m}"${hints[i]}`).join(', ')}.`);
        }
        notFound.push(...missing);
      }
      const result = getFieldSecurity(index, { object: obj, fields, principal, principalKind, access });
      if (notFound.length === 0) {
        await emitJson(result);
        return 0;
      }
      const warning =
        `${notFound.map((m) => `"${m}"`).join(', ')} ${notFound.length === 1 ? 'is' : 'are'} not in this offline source and ${notFound.length === 1 ? 'is' : 'are'} left out. ` +
        `SFDX and Metadata API sources hold only the fields that were retrieved, so standard fields are often missing; ` +
        `the org may still have ${notFound.length === 1 ? 'this field' : 'these fields'}. Load the org (--source live) or a snapshot of it to see them.`;
      await emitJson({ ...result, warnings: [...(result.warnings ?? []), warning] });
      return 0;
    };
  }

  if (command === 'soql-build') {
    const fields = oneOf('fields', 'field');
    if (fields !== undefined && flags.has('field-mode')) {
      throw new Error(`Pass --${flags.has('fields') ? 'fields' : 'field'} or --field-mode, not both: --field-mode picks the fields only when none are named.`);
    }
    const opts = {
      object: requireFlag('object'),
      fields: fields?.split(',').map((x) => x.trim()).filter(Boolean),
      fieldMode: enumFlag(flags, 'field-mode', ['keys', 'all', 'custom'] as const, 'keys'),
      includeParents: csvFlag(flags, 'parents'),
      includeChildren: csvFlag(flags, 'children'),
      forPrincipal: oneOf('for-principal', 'principal'),
      where: strFlag(flags, 'where'),
      orderBy: strFlag(flags, 'order-by'),
      limit: intFlag(flags, 'limit', 1, 50_000),
    };
    return async (index) => {
      await emitJson(buildSoql(index, opts));
      return 0;
    };
  }

  if (command === 'key-prefix') {
    const prefix = oneOf('prefix', 'object');
    if (!prefix) throw new Error('Command "key-prefix" requires --prefix.');
    return async (index) => {
      const result = lookupKeyPrefix(index, prefix);
      // Metadata XML carries no key prefixes, so an offline source can never match one.
      const noPrefixes = !index.model.objects.some((o) => o.keyPrefix);
      const warnings = noPrefixes
        ? ['No object in this model has a key prefix: SFDX and Metadata API sources do not carry them. Load a live org (--source live), or a snapshot of one, to resolve prefixes.']
        : [];
      await emitJson(warnings.length > 0 ? { ...result, warnings } : result);
      return 0;
    };
  }

  if (command === 'export-dict') {
    const opts = {
      format: enumFlag(flags, 'format', ['markdown', 'html'] as const, 'markdown'),
      objects,
      kinds: csvEnumFlag(flags, 'kinds', OBJECT_KINDS),
      namespace: strFlag(flags, 'namespace'),
      layer: strFlag(flags, 'layer'),
      tag: strFlag(flags, 'tag'),
      includeStubs: boolFlag(flags, 'include-stubs'),
      includeFlsDetails: boolFlag(flags, 'include-fls-details'),
      includeSystem,
      includeMermaid: boolFlag(flags, 'include-mermaid'),
      title: strFlag(flags, 'title'),
    };
    return async (index) => {
      await emitOutput(generateDataDictionary(index, opts), outPath, io.stdout);
      return 0;
    };
  }

  if (command === 'export-svg') {
    const layer = strFlag(flags, 'layer');
    const tag = strFlag(flags, 'tag');
    const depth = intFlag(flags, 'depth', 0, 5) ?? 1;
    const maxObjects = intFlag(flags, 'max-objects', 1, 150) ?? 40;
    const maxFields = intFlag(flags, 'max-fields', 1, 100) ?? 18;
    const hideAudit = boolFlag(flags, 'include-audit') ? false : true;
    const kinds = csvEnumFlag(flags, 'kinds', RELATIONSHIP_KINDS);
    const svgOpts = {
      fields: enumFlag(flags, 'fields', ['none', 'keys', 'all'] as const, 'keys'),
      maxFieldsPerObject: maxFields,
      showSharing: !boolFlag(flags, 'no-sharing'),
      showLegend: !boolFlag(flags, 'no-legend'),
      theme: enumFlag(flags, 'theme', ['light', 'dark'] as const, 'light'),
    };
    return async (index) => {
      const seeds =
        objects || layer || tag
          ? resolveDiagramSeeds(index, { objects, layer, tag })
          : index.model.objects.filter((o) => !o.stub && o.kind !== 'system').slice(0, 20).map((o) => o.apiName);
      const n = neighbourhood(index, seeds, { depth, maxObjects, kinds, hideAudit });
      await emitOutput(toSvgDiagram(index, n.objects, n.relationships, svgOpts), outPath, io.stdout);
      return 0;
    };
  }

  if (command === 'export-schema') {
    const format = enumFlag(flags, 'format', ['sql', 'dbml', 'sfdx-xml'] as const satisfies readonly SchemaExportFormat[], 'sql');
    const selection = {
      objects,
      kinds: csvEnumFlag(flags, 'kinds', OBJECT_KINDS),
      namespace: strFlag(flags, 'namespace'),
      layer: strFlag(flags, 'layer'),
      tag: strFlag(flags, 'tag'),
      includeStubs: boolFlag(flags, 'include-stubs'),
      includeSystem,
    };
    if (format !== 'sql') rejectUnused(flags, ['schema'], sourceFlags, `by --format ${format}, only with --format sql`);
    const schemaName = strFlag(flags, 'schema');
    return async (index) => {
      // A folder gets one file per document; stdout or a file gets the concatenated preview.
      if (format === 'sfdx-xml' && outPath && (await isDirectoryOutput(outPath))) {
        io.stdout(`${JSON.stringify(await writeSfdxXmlTree(index, selection, outPath), null, 2)}\n`);
        return 0;
      }
      await emitOutput(exportSchema(index, { format, ...selection, schemaName }), outPath, io.stdout);
      return 0;
    };
  }

  throw new Error(`Unknown command "${command}". Run "help" for usage.`);
}

/** Edit distance between two strings, for "did you mean" hints. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Field names close to a name that was not found: a small edit distance (a misspelling) and, with
 * `includeContaining`, names that contain it or are contained in it (a hint, not proof of a typo).
 */
function closeFieldNames(name: string, fieldNames: readonly string[], includeContaining: boolean): string[] {
  const lower = name.toLowerCase();
  const limit = lower.length <= 4 ? 1 : 2;
  return fieldNames
    .filter((f) => {
      const fl = f.toLowerCase();
      return editDistance(lower, fl) <= limit || (includeContaining && (fl.includes(lower) || lower.includes(fl)));
    })
    .slice(0, 6);
}

/** The annotate flags each action reads, besides --action and --save. */
const ANNOTATE_ACTION_FLAGS: Record<(typeof ANNOTATE_ACTIONS)[number], readonly string[]> = {
  list: [],
  'set-layer': ['name', 'description', 'color', 'objects', 'mode'],
  'set-tag': ['name', 'description', 'color', 'objects', 'mode'],
  'delete-layer': ['name'],
  'delete-tag': ['name'],
  'add-note': ['id', 'title', 'body', 'target-object', 'layer'],
  'delete-note': ['id'],
  'auto-layer': ['no-apply'],
};

// Early Node 24 releases lack import.meta.main. Resolve the entry URL so symlinked installs work too.
if (import.meta.main ?? (process.argv[1] !== undefined && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
