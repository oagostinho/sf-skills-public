// CLI argument handling: an explicit source, flags checked per command, arguments checked before
// any load, and the commands and flags the docs show still working.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCli } from '../src/cli/index.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { ModelIndex } from '../src/core/query.ts';
import { validateModel } from '../src/core/validate.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');
const ENV = { SF_INSTANCE_URL: 'https://demo.my.salesforce.com', SF_ACCESS_TOKEN: 'secret-token-value' };

interface Run {
  code: number;
  out: string;
  err: string;
  fetchCalls: number;
  orgsResolved: string[];
}

/** Runs the CLI with a counting fake fetch and an org resolver that records what it was asked for. */
async function run(argv: string[], env: Record<string, string | undefined> = ENV): Promise<Run> {
  let out = '';
  let err = '';
  let fetchCalls = 0;
  const orgsResolved: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    fetchCalls++;
    return demoFetch(url, init);
  };
  const code = await runCli(argv, {
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    env,
    fetch,
    resolveOrg: async (org) => {
      orgsResolved.push(org);
      return { instanceUrl: ENV.SF_INSTANCE_URL, accessToken: ENV.SF_ACCESS_TOKEN };
    },
  });
  return { code, out, err, fetchCalls, orgsResolved };
}

const exists = (p: string) => access(p).then(() => true, () => false);

let dir = '';
let snap = '';
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sf-cli-'));
  snap = path.join(dir, 'org.model.json');
  assert.equal((await run(['snapshot', '--source', 'demo', '--output', snap])).code, 0);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('a path or org without --source is refused instead of loading the demo', () => {
  it('names the --source value to add, and loads nothing', async () => {
    const out = path.join(dir, 'never.model.json');
    const cases: Array<[string[], RegExp]> = [
      [['objects', '--path', 'sfdx.json', '--limit', '3'], /--path is given without --source.*Add --source snapshot/],
      [['summary', '--path', EXAMPLE], /--path is given without --source.*Add --source sfdx/],
      [['validate', '--path', EXAMPLE], /--path is given without --source/],
      [['validate', '--target-org', 'prod'], /--target-org is given without --source.*Add --source live/],
      [['snapshot', '--target-org', 'my-prod', '--output', out], /Add --source live/],
      [['summary', '--api-version', '62.0'], /--api-version is given without --source.*Add --source live/],
    ];
    for (const [argv, message] of cases) {
      const r = await run(argv);
      assert.equal(r.code, 1, argv.join(' '));
      assert.match(r.err, message);
      assert.equal(r.out, '');
      assert.equal(r.fetchCalls, 0);
      assert.deepEqual(r.orgsResolved, []);
    }
    assert.equal(await exists(out), false);
  });

  it('does the same for each side of diff', async () => {
    const target = await run(['diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--target-org', 'my-prod', '--format', 'markdown']);
    assert.equal(target.code, 1);
    assert.match(target.err, /--target-org is given without --target-source.*Add --target-source live/);
    assert.deepEqual(target.orgsResolved, []);
    const targetPath = await run(['diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--target-path', 'sfdx.json']);
    assert.match(targetPath.err, /--target-path is given without --target-source/);
    const base = await run(['diff', '--base-path', EXAMPLE, '--target-source', 'demo']);
    assert.match(base.err, /--base-path is given without --base-source.*Add --base-source sfdx/);
    const baseOrg = await run(['diff', '--base-org', 'prod', '--target-source', 'demo']);
    assert.match(baseOrg.err, /Add --base-source live/);
  });

  it('still defaults to the demo with no source flags, and says so on stderr', async () => {
    const implicit = await run(['summary']);
    assert.equal(implicit.code, 0);
    assert.match(implicit.err, /No --source given: loaded the invented demo org/);
    const explicit = await run(['summary', '--source', 'demo']);
    assert.equal(explicit.code, 0);
    assert.equal(explicit.err, '');
    const diff = await run(['diff', '--base-source', 'sfdx', '--base-path', EXAMPLE]);
    assert.equal(diff.code, 0, diff.err);
    assert.match(diff.err, /No --target-source given: the target side is the invented demo org/);
  });

  it('a live side with --target-source live reads the named org', async () => {
    const r = await run(['diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--target-source', 'live', '--target-org', 'my-prod', '--objects', 'Account']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.orgsResolved, ['my-prod']);
    assert.equal(JSON.parse(r.out).target.type, 'live');
  });

  it('rejects an empty live object selection before reading either org', async () => {
    for (const argv of [
      ['summary', '--source', 'live', '--objects='],
      ['diff', '--base-source', 'live', '--base-org', 'first', '--target-source', 'live', '--objects', ' , '],
    ]) {
      const result = await run(argv);
      assert.equal(result.code, 1);
      assert.match(result.err, /--objects requires at least one/);
      assert.equal(result.fetchCalls, 0);
      assert.deepEqual(result.orgsResolved, []);
    }
  });

  it('keeps an empty alias or incomplete token pair from selecting the default org', async () => {
    for (const argv of [
      ['summary', '--source', 'live', '--target-org='],
      ['diff', '--base-source', 'live', '--base-org', ' ', '--target-source', 'demo'],
      ['org-inspect', '--target-org='],
    ]) {
      const result = await run(argv, { SF_TARGET_ORG: 'default' });
      assert.equal(result.code, 1);
      assert.match(result.err, /requires a non-empty value/);
      assert.deepEqual(result.orgsResolved, []);
      assert.equal(result.fetchCalls, 0);
    }
    for (const partial of [{ SF_ACCESS_TOKEN: 'example' }, { SF_INSTANCE_URL: ENV.SF_INSTANCE_URL }]) {
      const result = await run(['summary', '--source', 'live'], { ...partial, SF_TARGET_ORG: 'default' });
      assert.equal(result.code, 1);
      assert.match(result.err, /Set both SF_INSTANCE_URL and SF_ACCESS_TOKEN/);
      assert.deepEqual(result.orgsResolved, []);
      assert.equal(result.fetchCalls, 0);
    }
  });
});

describe('flags a command or source does not read are errors', () => {
  it('lists the valid flags and suggests a close one', async () => {
    const depth = await run(['dependencies', '--source', 'demo', '--object', 'Invoice_Line__c', '--depth', '1']);
    assert.equal(depth.code, 1);
    assert.match(depth.err, /--depth is not a flag of "dependencies" \(did you mean --max-depth\?\)/);
    assert.match(depth.err, /takes --object, --max-depth/);
    const format = await run(['validate', '--source', 'demo', '--format', 'markdown']);
    assert.match(format.err, /--format is not a flag of "validate"/);
    const failOn = await run(['describe', '--source', 'demo', '--object', 'Account', '--fail-on', 'warning']);
    assert.match(failOn.err, /--fail-on is not a flag of "describe"/);
    const unknown = await run(['objects', '--source', 'demo', '--bogus']);
    assert.match(unknown.err, /Unknown flag --bogus\. "objects" takes --search/);
    const workbench = await run(['soql-run', '--source', 'demo', '--query', 'SELECT Id FROM Account']);
    assert.match(workbench.err, /takes no --source/);
    assert.equal(workbench.fetchCalls, 0);
  });

  it('rejects a source flag that the chosen source does not read', async () => {
    const demoPath = await run(['summary', '--source', 'demo', '--path', EXAMPLE]);
    assert.match(demoPath.err, /--path is not used by "summary" with --source demo; it is read by --source sfdx and snapshot/);
    const sfdxObjects = await run(['describe', '--source', 'sfdx', '--path', EXAMPLE, '--object', 'Account', '--objects', 'Account']);
    assert.match(sfdxObjects.err, /--objects is not used by "describe" with --source sfdx/);
    const sfdxOrg = await run(['summary', '--source', 'sfdx', '--path', EXAMPLE, '--target-org', 'prod']);
    assert.match(sfdxOrg.err, /--target-org is not used/);
    const diffSide = await run(['diff', '--base-source', 'demo', '--base-path', 'x', '--target-source', 'demo']);
    assert.match(diffSide.err, /--base-path is not used with --base-source demo/);
    const apiVersion = await run(['diff', '--base-source', 'demo', '--target-source', 'demo', '--api-version', '62.0']);
    assert.match(apiVersion.err, /--api-version is used only by a live side/);
  });

  it('rejects flags that the chosen mode or action does not read', async () => {
    assert.match((await run(['fls', '--source', 'demo', '--report', '--fields', 'Name'])).err, /--fields is not used by the org-wide audit/);
    assert.match((await run(['fls', '--source', 'demo', '--object', 'Account', '--objects', 'Contact'])).err, /--objects is not used by "fls --object"/);
    assert.match((await run(['dependencies', '--source', 'demo', '--topo', '--object', 'Account'])).err, /Pass --topo or --object, not both/);
    assert.match((await run(['dependencies', '--source', 'demo', '--topo', '--max-depth', '2'])).err, /--max-depth is not used by the topological order/);
    const color = await run(['annotate', '--source', 'demo', '--action', 'delete-layer', '--name', 'X', '--color', '#000000', '--save', path.join(dir, 'a.json')]);
    assert.match(color.err, /--color is not used by --action delete-layer, which takes --name/);
    assert.match((await run(['soql-build', '--source', 'demo', '--object', 'Account', '--fields', 'Name', '--field', 'Id'])).err, /Pass --fields or --field, not both/);
  });

  it('fls --fields fails on a field the object does not have, as soql-build does', async () => {
    const r = await run(['fls', '--source', 'demo', '--object', 'Account', '--fields', 'Nope,Name']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Object Account has no field named "Nope"/);
    const ok = await run(['fls', '--source', 'demo', '--object', 'Account', '--fields', 'name']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).returnedFields, 1);
  });

  it('every command and flag the docs show still runs', async () => {
    const svg = path.join(dir, 'erd.svg');
    const live = ['--source', 'live', '--target-org', 'my-alias'];
    const documented: string[][] = [
      ['summary', '--source', 'demo'],
      ['summary', '--source', 'sfdx', '--path', EXAMPLE],
      ['snapshot', ...live, '--objects', 'Account,Contact,Project__c', '--output', path.join(dir, 'live.model.json')],
      ['summary', '--source', 'live', '--objects', 'Account', '--include-system', '--no-fls', '--api-version', '62.0', '--label', 'Prod'],
      ['objects', '--source', 'snapshot', '--path', snap, '--search', 'a', '--kinds', 'custom,standard', '--namespace', '', '--internal-sharing', 'Private,Read', '--include-stubs', '--limit', '100', '--offset', '0'],
      ['describe', '--source', 'snapshot', '--path', snap, '--object', 'Account', '--fields', 'relationships', '--field-search', 'name', '--no-picklists', '--include-fls-grants'],
      ['relationships', '--source', 'snapshot', '--path', snap, '--object', 'Project__c', '--direction', 'incoming', '--kinds', 'masterDetail,lookup', '--hide-audit', '--limit', '200'],
      ['find-fields', '--source', 'snapshot', '--path', snap, '--query', 'budget', '--limit', '50'],
      ['key-prefix', '--source', 'snapshot', '--path', snap, '--prefix', '001000000000001AAA'],
      ['diagram', '--source', 'snapshot', '--path', snap, '--objects', 'Project__c,Invoice__c', '--depth', '1', '--max-objects', '40', '--fields', 'keys', '--kinds', 'lookup', '--include-audit'],
      ['sharing', '--source', 'snapshot', '--path', snap, '--objects', 'Account,Contact,Project__c'],
      ['sharing-report', '--source', 'snapshot', '--path', snap],
      ['fls', '--source', 'snapshot', '--path', snap, '--object', 'Account', '--fields', 'Industry,Name', '--principal', 'System Administrator', '--principal-kind', 'profile', '--access', 'any'],
      ['fls', '--source', 'snapshot', '--path', snap, '--report', '--objects', 'Account', '--kinds', 'custom', '--principal', 'Sales', '--include-system'],
      ['validate', '--source', 'sfdx', '--path', EXAMPLE, '--min-severity', 'error', '--fail-on', 'never', '--rules', 'SF001,SF005', '--objects', 'Account', '--include-system', '--output', path.join(dir, 'report.json')],
      ['diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--target-source', 'snapshot', '--target-path', snap, '--format', 'markdown', '--output', path.join(dir, 'diff.md'),
        '--objects', 'Account', '--kinds', 'custom,standard', '--namespace', '', '--include-stubs', '--include-system', '--ignore-audit', '--ignore-meta', '--no-sharing', '--no-fls'],
      ['dependencies', '--source', 'snapshot', '--path', snap, '--object', 'Account', '--max-depth', '5', '--no-indirect', '--hide-audit', '--kinds', 'masterDetail,lookup'],
      ['dependencies', '--source', 'snapshot', '--path', snap, '--topo', '--objects', 'Account,Contact', '--kinds', 'masterDetail,lookup', '--hide-audit'],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'list'],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'set-layer', '--name', 'Billing', '--objects', 'Invoice__c,Invoice_Line__c', '--color', '#2563eb', '--description', 'd', '--mode', 'replace', '--save', snap],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'set-tag', '--name', 'PII', '--objects', 'Contact,Lead', '--color', '#dc2626', '--save', snap],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'add-note', '--body', 'Owned by finance', '--id', 'n1', '--title', 't', '--target-object', 'Invoice__c', '--layer', 'Billing', '--save', snap],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'delete-note', '--id', 'n1', '--save', snap],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'auto-layer', '--no-apply'],
      ['annotate', '--source', 'snapshot', '--path', snap, '--action', 'auto-layer', '--save', snap],
      ['export-svg', '--source', 'snapshot', '--path', snap, '--objects', 'Project__c,Milestone__c', '--output', svg, '--depth', '1', '--max-objects', '40', '--fields', 'keys', '--max-fields', '18', '--kinds', 'masterDetail,lookup', '--include-audit', '--no-sharing', '--no-legend', '--theme', 'dark'],
      ['export-dict', '--source', 'snapshot', '--path', snap, '--format', 'html', '--output', path.join(dir, 'dictionary.html'), '--include-mermaid', '--include-fls-details', '--title', 'Acme',
        '--objects', 'Account', '--kinds', 'standard', '--namespace', '', '--layer', 'Billing', '--include-stubs', '--include-system'],
      ['export-schema', '--source', 'snapshot', '--path', snap, '--format', 'sql', '--output', path.join(dir, 'schema.sql'), '--schema', 'salesforce', '--tag', 'PII'],
      ['export-schema', '--source', 'snapshot', '--path', snap, '--format', 'dbml', '--output', path.join(dir, 'schema.dbml'), '--tag', 'PII'],
      ['soql-build', '--source', 'snapshot', '--path', snap, '--object', 'Project__c', '--field-mode', 'keys', '--parents', 'Account__c', '--children', 'Milestone__c', '--for-principal', 'Standard User', '--where', "Status__c = 'Active'", '--order-by', 'Name', '--limit', '200'],
      ['objects', '--source', 'snapshot', '--path', snap, '--layer', 'Billing'],
      ['diagram', '--source', 'snapshot', '--path', snap, '--tag', 'PII'],
      ['export-schema', '--source', 'snapshot', '--path', snap, '--format', 'sfdx-xml', '--output', `${path.join(dir, 'force-app')}/`],
      ['soql-build', '--source', 'snapshot', '--path', snap, '--object', 'Project__c', '--fields', 'Name,Id'],
      ['soql-run', '--target-org', 'my-alias', '--query', "SELECT Id FROM Account WHERE Industry = 'X'", '--explain'],
      ['soql-run', '--target-org', 'my-alias', '--query', 'SELECT Id, Name FROM Account LIMIT 10', '--max-rows', '200', '--include-deleted', '--api-version', '62.0'],
      ['sosl-run', '--target-org', 'my-alias', '--query', 'FIND {acme} IN ALL FIELDS RETURNING Account(Name)', '--max-records', '200'],
      ['org-inspect', '--target-org', 'my-alias', '--limit-filter', 'DailyApi', '--top-limits', '30'],
      ['rest-get', '--target-org', 'my-alias', '--rest-path', '/services/data/v62.0/limits', '--max-response-chars', '100000'],
      ['help'],
    ];
    for (const argv of documented) {
      const r = await run(argv);
      assert.equal(r.code, 0, `${argv.join(' ')}\n${r.err}`);
    }
    assert.equal(await exists(svg), true);
  });
});

describe('arguments are checked before the model is loaded', () => {
  it('makes no org call when a required flag is missing or the command is unknown', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['snapshot', '--source', 'live'], /requires --output/],
      [['describe', '--source', 'live'], /requires --object/],
      [['describe', '--source', 'live', '--object', 'Account', '--fields', 'bogus'], /Invalid --fields/],
      [['bogus', '--source', 'live'], /Unknown command "bogus"/],
      [['annotate', '--source', 'live', '--action', 'set-layer', '--name', 'X'], /pass --save/],
      [['validate', '--source', 'live', '--fail-on', 'sometimes'], /Invalid --fail-on/],
      [['annotate', '--source', 'live', '--action', 'set-tag', '--name', 'X', '--color', 'red', '--save', path.join(dir, 'never.json')], /Invalid hex color/],
      [['soql-run', '--target-org', 'my-alias'], /requires --query/],
    ];
    for (const [argv, message] of cases) {
      const r = await run(argv);
      assert.equal(r.code, 1, argv.join(' '));
      assert.match(r.err, message);
      assert.equal(r.fetchCalls, 0, argv.join(' '));
      assert.deepEqual(r.orgsResolved, [], argv.join(' '));
    }
    assert.match((await run(['bogus', '--source', 'sfdx'])).err, /Unknown command "bogus"/);
    assert.match((await run(['summary', '--source', 'sfdx'])).err, /--source sfdx requires --path/);
  });

  it('warns that --objects limits a live load before a diagram follows neighbours', async () => {
    const r = await run(['diagram', '--source', 'live', '--objects', 'Account', '--depth', '1']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /--objects also limits what is loaded, so "diagram" cannot show neighbours outside Account/);
    const snapshotDiagram = await run(['diagram', '--source', 'snapshot', '--path', snap, '--objects', 'Account', '--depth', '1']);
    assert.equal(snapshotDiagram.err, '');
    const annotate = await run(['annotate', '--source', 'live', '--objects', 'Account', '--action', 'set-tag', '--name', 'T', '--save', path.join(dir, 'partial.json')]);
    assert.equal(annotate.code, 0, annotate.err);
    assert.match(annotate.err, /snapshot written by --save holds only Account, not the whole org/);
  });
});

describe('argument parsing', () => {
  it('matches enum values without regard to case', async () => {
    const rules = await run(['validate', '--source', 'demo', '--rules', 'sf001', '--fail-on', 'never']);
    assert.equal(rules.code, 0, rules.err);
    const sharing = await run(['objects', '--source', 'demo', '--internal-sharing', 'private']);
    assert.equal(sharing.code, 0, sharing.err);
    assert.ok(JSON.parse(sharing.out).objects.every((o: { internalSharing: string }) => o.internalSharing === 'Private'));
  });

  it('reports a value flag followed by another flag, short flags and repeated flags clearly', async () => {
    assert.match((await run(['describe', '--source', 'demo', '--object', '--fields', 'all'])).err, /^Flag --object requires a value\./);
    assert.match((await run(['objects', '-x'])).err, /^Unknown flag -x/);
    assert.match((await run(['objects', '--source', 'demo', '--limit', '1', '--limit', '2'])).err, /--limit is given more than once/);
  });

  it('diff error messages name the side flags', async () => {
    assert.match((await run(['diff', '--base-source', 'snapshot', '--target-source', 'demo'])).err, /requires --base-path/);
    const noCreds = await run(['diff', '--base-source', 'live', '--target-source', 'demo'], {});
    assert.equal(noCreds.code, 1);
    assert.match(noCreds.err, /Pass --base-org/);
  });

  it('uses SF_TARGET_ORG when no flag or token pair is given, and names it when nothing is set', async () => {
    const viaEnv = await run(['org-inspect'], { SF_TARGET_ORG: 'env-org' });
    assert.equal(viaEnv.code, 0, viaEnv.err);
    assert.deepEqual(viaEnv.orgsResolved, ['env-org']);
    const none = await run(['org-inspect'], {});
    assert.match(none.err, /SF_TARGET_ORG/);
  });
});

describe('validate refuses to pass a source with nothing in it', () => {
  it('exits 1 on a folder with no object metadata', async () => {
    const empty = path.join(dir, 'empty-project');
    await mkdir(empty, { recursive: true });
    const r = await run(['validate', '--source', 'sfdx', '--path', empty]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Nothing to validate: the source has no object metadata/);
    assert.equal(r.out, '');
  });

  it('says so when only system objects were loaded', async () => {
    const model = await loadDemo();
    model.objects = model.objects.map((o) => ({ ...o, kind: 'system' as const }));
    const index = new ModelIndex(model);
    assert.throws(() => validateModel(index), /every loaded object is a system object/);
    assert.ok(validateModel(index, { includeSystem: true }).objectsChecked > 0);
  });
});

describe('key-prefix on a source without key prefixes', () => {
  it('warns instead of returning an unexplained empty list', async () => {
    const offline = JSON.parse((await run(['key-prefix', '--source', 'sfdx', '--path', EXAMPLE, '--prefix', '001'])).out);
    assert.deepEqual(offline.matches, []);
    assert.match(offline.warnings[0], /do not carry them/);
    const demo = JSON.parse((await run(['key-prefix', '--source', 'demo', '--prefix', '001'])).out);
    assert.equal(demo.matches[0].apiName, 'Account');
    assert.equal(demo.warnings, undefined);
  });
});
