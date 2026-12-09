// Final review, CLI cluster: query checks before credentials, rest-get query-parameter checks,
// output folders checked before loading, strict flags, offline fls --fields, sf missing on Windows.
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCli } from '../src/cli/index.ts';
import { demoFetch } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { validateRestGetPath } from '../src/core/workbench.ts';
import { sfOrgDisplay } from '../src/sf-auth.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');
const CREDS = { instanceUrl: 'https://demo.my.salesforce.com', accessToken: 'secret-token-value' };

interface Run {
  code: number;
  out: string;
  err: string;
  fetchCalls: number;
  orgsResolved: string[];
}

async function run(argv: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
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
      return CREDS;
    },
  });
  return { code, out, err, fetchCalls, orgsResolved };
}

let dir = '';
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sf-final-cli-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('soql-run / sosl-run check the query before resolving credentials (DOC-2)', () => {
  for (const args of [
    ['soql-run', '--target-org', 'my-alias', '--query', 'SELECT Id FROM Account FOR VIEW'],
    ['soql-run', '--target-org', 'my-alias', '--query', 'DELETE FROM Account'],
    ['soql-run', '--target-org', 'my-alias', '--query', 'SELECT Id FROM Account; SELECT Id FROM Contact'],
    ['sosl-run', '--target-org', 'my-alias', '--query', 'SELECT Id FROM Account'],
    ['sosl-run', '--target-org', 'my-alias', '--query', 'FIND {x} RETURNING KnowledgeArticleVersion(Id) UPDATE TRACKING'],
  ]) {
    it(`refuses ${args[4]} with no sf call`, async () => {
      const r = await run(args);
      assert.equal(r.code, 1);
      assert.deepEqual(r.orgsResolved, []);
      assert.equal(r.fetchCalls, 0);
    });
  }

  it('still runs a read-only SELECT', async () => {
    const r = await run(['soql-run', '--target-org', 'my-alias', '--query', 'SELECT Id FROM Account LIMIT 1']);
    assert.deepEqual(r.orgsResolved, ['my-alias']);
  });
});

describe('rest-get query parameters (SEC-2, SEC-5)', () => {
  it('applies the soql-run checks to q and explain on query and queryAll', () => {
    for (const bad of [
      '/services/data/v62.0/query?q=SELECT+Id+FROM+Account+FOR%1CVIEW',
      '/services/data/v62.0/query?q=SELECT+Id+FROM+Account%3B+DELETE',
      '/services/data/v62.0/queryAll?q=SELECT+Id+FROM+Account%00',
      '/services/data/v62.0/query?explain=SELECT+Id+FROM+Account%3B',
      '/services/data/v62.0/tooling/query?q=SELECT+Id+FROM+ApexClass%3B',
    ]) {
      assert.throws(() => validateRestGetPath(bad), /control characters|semicolons/, bad);
    }
    assert.throws(() => validateRestGetPath('/services/data/v62.0/query?explain=SELECT+Id+FROM+Account+FOR+UPDATE'), /writes/);
    assert.doesNotThrow(() => validateRestGetPath("/services/data/v62.0/query?q=SELECT+Id+FROM+Account+WHERE+Name+%3D+'a%3Bb'"));
    assert.doesNotThrow(() => validateRestGetPath('/services/data/v62.0/query?explain=00OD0000001ZbP7MAK'));
  });

  it('applies the sosl-run checks to q on the bare search resource', () => {
    assert.throws(() => validateRestGetPath('/services/data/v62.0/search?q=FIND+%7Bx%7D%3B'), /semicolons/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/tooling/search?q=FIND+%7Bx%7D+UPDATE+VIEWSTAT'), /writes/);
  });

  it('reads q on search subresources as plain text, not SOSL', () => {
    assert.doesNotThrow(() => validateRestGetPath('/services/data/v62.0/search/suggestions?q=update+tracking&sobject=Account'));
    assert.doesNotThrow(() => validateRestGetPath('/services/data/v62.0/search/suggestTitleMatches?q=for+view&articleType=KnowledgeArticleVersion'));
    assert.throws(() => validateRestGetPath('/services/data/v62.0/search/suggestions?q=acme&updateTracking=true'), /writes view/);
  });

  it('refuses control characters in any query parameter', () => {
    assert.throws(() => validateRestGetPath('/services/data/v62.0/sobjects/Account?x=%01'), /control characters/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/search/suggestions?q=a%1Fb&sobject=Account'), /control characters/);
  });

  it('matches q and explain in any letter case (reviewer)', () => {
    assert.throws(() => validateRestGetPath('/services/data/v62.0/query?Q=SELECT+Id+FROM+Account+FOR+VIEW'), /writes/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/queryAll?EXPLAIN=SELECT+Id+FROM+Account%3B'), /semicolons/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/search?Q=FIND+%7Bx%7D+UPDATE+TRACKING'), /writes/);
    assert.doesNotThrow(() => validateRestGetPath('/services/data/v62.0/query?Q=SELECT+Id+FROM+Account'));
  });

  it('the CLI sends nothing for such a path', async () => {
    const r = await run(['rest-get', '--target-org', 'my-alias', '--rest-path', '/services/data/v62.0/query?q=SELECT+Id+FROM+Account+FOR%1CVIEW']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.orgsResolved, []);
    assert.equal(r.fetchCalls, 0);
  });
});

describe('--output / --save folders are checked before loading (DOC-3)', () => {
  it('keeps the annotation report from overwriting the saved snapshot', async () => {
    const snapshot = path.join(dir, 'original.model.json');
    const alias = path.join(dir, 'same-file.json');
    const report = path.join(dir, 'annotations.json');
    const original = await run(['snapshot', '--source', 'demo', '--output', snapshot]);
    assert.equal(original.code, 0, original.err);
    const before = await readFile(snapshot, 'utf8');
    await link(snapshot, alias);
    for (const file of [snapshot, alias]) {
      const failed = await run(['annotate', '--source', 'live', '--target-org', 'demo', '--save', snapshot, '--output', file]);
      assert.equal(failed.code, 1);
      assert.match(failed.err, /separate files/);
      assert.equal(failed.fetchCalls, 0);
      assert.deepEqual(failed.orgsResolved, []);
      assert.equal(await readFile(snapshot, 'utf8'), before);
    }
    const ok = await run(['annotate', '--source', 'snapshot', '--path', snapshot, '--action', 'add-note', '--body', 'Owner review', '--save', snapshot, '--output', report]);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(await readFile(snapshot, 'utf8')).annotations.notes[0].body, 'Owner review');
    assert.equal(JSON.parse(await readFile(report, 'utf8')).saved, snapshot);
    if (process.platform !== 'win32') {
      assert.equal((await stat(snapshot)).mode & 0o077, 0);
      assert.equal((await stat(report)).mode & 0o077, 0);
    }
  });

  it('preserves a snapshot used as input when a report points back to it', async () => {
    const input = path.join(dir, 'report-input.model.json');
    assert.equal((await run(['snapshot', '--source', 'demo', '--output', input])).code, 0);
    const before = await readFile(input, 'utf8');
    for (const argv of [
      ['summary', '--source', 'snapshot', '--path', input],
      ['diff', '--base-source', 'live', '--base-org', 'demo', '--target-source', 'snapshot', '--target-path', input],
    ]) {
      const failed = await run([...argv, '--output', input]);
      assert.equal(failed.code, 1);
      assert.match(failed.err, /--output file separate from/);
      assert.deepEqual(failed.orgsResolved, []);
      assert.equal(failed.fetchCalls, 0);
      assert.equal(await readFile(input, 'utf8'), before);
    }
    assert.equal((await run(['snapshot', '--source', 'snapshot', '--path', input, '--output', input])).code, 0);
  });

  it('snapshot --source live fails on a missing folder with no org call', async () => {
    const r = await run(['snapshot', '--source', 'live', '--target-org', 'x', '--output', path.join(dir, 'nodir', 'x.model.json')]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Directory ".*nodir" does not exist; create it or choose another --output/);
    assert.doesNotMatch(r.err, /ENOENT/);
    assert.deepEqual(r.orgsResolved, []);
    assert.equal(r.fetchCalls, 0);
  });

  it('annotate --save, export-schema, diff and the workbench commands check it too', async () => {
    const missing = path.join(dir, 'nodir', 'f');
    const save = await run(['annotate', '--source', 'demo', '--action', 'auto-layer', '--save', missing]);
    assert.match(save.err, /does not exist; create it or choose another --save/);
    const schema = await run(['export-schema', '--source', 'demo', '--output', missing]);
    assert.match(schema.err, /choose another --output/);
    const diff = await run(['diff', '--base-source', 'demo', '--target-source', 'live', '--target-org', 'x', '--output', missing]);
    assert.match(diff.err, /choose another --output/);
    assert.deepEqual(diff.orgsResolved, []);
    const soql = await run(['soql-run', '--target-org', 'x', '--query', 'SELECT Id FROM Account', '--output', missing]);
    assert.match(soql.err, /choose another --output/);
    assert.deepEqual(soql.orgsResolved, []);
    const isDir = await run(['summary', '--source', 'demo', '--output', dir]);
    assert.match(isDir.err, /is a directory; name a file/);
  });

  it('export-schema --format sfdx-xml still creates a new folder tree', async () => {
    const r = await run(['export-schema', '--source', 'demo', '--format', 'sfdx-xml', '--output', path.join(dir, 'new', 'tree') + '/']);
    assert.equal(r.code, 0, r.err);
    assert.ok(JSON.parse(r.out).objectFiles > 0);
  });

  it('export-schema --format sfdx-xml refuses a non-empty folder before a live load (reviewer)', async () => {
    const full = path.join(dir, 'full');
    await mkdir(full, { recursive: true });
    await writeFile(path.join(full, 'keep.txt'), 'x');
    const r = await run(['export-schema', '--source', 'live', '--target-org', 'x', '--format', 'sfdx-xml', '--output', full + '/']);
    assert.equal(r.code, 1);
    assert.match(r.err, /is not empty/);
    assert.deepEqual(r.orgsResolved, []);
    assert.equal(r.fetchCalls, 0);
    const file = path.join(dir, 'a-file');
    await writeFile(file, 'x');
    const notDir = await run(['export-schema', '--source', 'live', '--target-org', 'x', '--format', 'sfdx-xml', '--output', file + '/']);
    assert.match(notDir.err, /exists and is not a directory/);
    assert.equal(notDir.fetchCalls, 0);
  });

  it('an existing folder still works', async () => {
    const r = await run(['summary', '--source', 'demo', '--output', path.join(dir, 'summary.json')]);
    assert.equal(r.code, 0, r.err);
  });
});

describe('strict flags (F7, DOC-5, DOC-6)', () => {
  it('export-schema --schema is used only with --format sql', async () => {
    for (const format of ['dbml', 'sfdx-xml']) {
      const r = await run(['export-schema', '--source', 'demo', '--format', format, '--schema', 'foo']);
      assert.equal(r.code, 1, format);
      assert.match(r.err, new RegExp(`--schema is not used by --format ${format}, only with --format sql`));
    }
    const ok = await run(['export-schema', '--source', 'demo', '--format', 'sql', '--schema', 'foo']);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /foo/);
  });

  it('soql-build refuses --fields together with --field-mode', async () => {
    const r = await run(['soql-build', '--source', 'demo', '--object', 'Account', '--fields', 'Name', '--field-mode', 'all']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Pass --fields or --field-mode, not both/);
    const ok = await run(['soql-build', '--source', 'demo', '--object', 'Account', '--field-mode', 'all']);
    assert.equal(ok.code, 0, ok.err);
  });

  it('a flag-list message names each flag once', async () => {
    for (const args of [['validate', '--source', 'demo', '--format', 'json'], ['fls', '--source', 'demo', '--bogus']]) {
      const r = await run(args);
      assert.equal(r.code, 1);
      for (const flag of ['--objects', '--include-system']) {
        assert.equal(r.err.match(new RegExp(`${flag}\\b`, 'g'))?.length, 1, `${flag} listed once: ${r.err}`);
      }
    }
  });

  it('help says --api-version without --source is refused', async () => {
    const r = await run(['help']);
    assert.match(r.out, /--path \/ --target-org \/ --api-version are refused/);
  });
});

describe('fls --fields on an offline source (PKG-3)', () => {
  it('leaves out a standard field the project did not retrieve, with a warning', async () => {
    const r = await run(['fls', '--source', 'sfdx', '--path', EXAMPLE, '--object', 'Account', '--fields', 'Industry,Region__c']);
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.deepEqual(out.fields.map((f: { apiName: string }) => f.apiName), ['Region__c']);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /"Industry" is not in this offline source.*standard fields are often missing/);
  });

  it('still fails on a likely misspelling, with a hint', async () => {
    const r = await run(['fls', '--source', 'sfdx', '--path', EXAMPLE, '--object', 'Account', '--fields', 'Regoin__c']);
    assert.equal(r.code, 1);
    assert.match(r.err, /no field named "Regoin__c" \(did you mean Region__c\?\)/);
  });

  it('a complete source still fails on any unknown name, and the documented example runs on the demo', async () => {
    const bad = await run(['fls', '--source', 'demo', '--object', 'Account', '--fields', 'Industry,Rating']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /Object Account has no field named "Rating"/);
    const ok = await run(['fls', '--source', 'demo', '--object', 'Account', '--fields', 'Industry,AnnualRevenue']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).returnedFields, 2);
  });
});

describe('sf missing on a localised Windows (SEC-3)', () => {
  it('reads cmd.exe exit code 9009 as "not installed", whatever the language', async () => {
    const runner = async () => {
      throw Object.assign(new Error('Command failed'), { code: 9009, stderr: "'sf' não é reconhecido como um comando interno\r\n" });
    };
    await assert.rejects(sfOrgDisplay('my-org', runner), /Salesforce CLI \(sf\) is not installed/);
  });

  it('another failure still points at the alias', async () => {
    const runner = async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'No authorization information found' });
    };
    await assert.rejects(sfOrgDisplay('my-org', runner), /Check that the org alias exists/);
  });
});
