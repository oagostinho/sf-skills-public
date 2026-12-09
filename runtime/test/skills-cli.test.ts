// Tests for the CLI commands (objects, describe, sharing, annotate, ...).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli/index.ts';
import { demoFetch } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { assertSafeTargetOrg, sfOrgDisplay } from '../src/sf-auth.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');

async function run(argv: string[], io: Parameters<typeof runCli>[1] = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(argv, { ...io, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err };
}

describe('read commands', () => {
  it('summary counts objects, fields and relationships', async () => {
    const r = await run(['summary', '--source', 'demo']);
    assert.equal(r.code, 0);
    const s = JSON.parse(r.out);
    assert.ok(s.objects > 10 && s.fields > 50 && s.relationships > 10);
  });

  it('objects filters by text, kind and paginates', async () => {
    const r = await run(['objects', '--source', 'demo', '--search', 'project', '--kinds', 'custom', '--limit', '1']);
    const v = JSON.parse(r.out);
    assert.equal(v.returned, 1);
    assert.equal(v.objects[0].kind, 'custom');
    assert.equal(v.truncated, v.total > 1);
    const bad = await run(['objects', '--source', 'demo', '--internal-sharing', 'Nope']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /Invalid --internal-sharing/);
  });

  it('describe returns sharing evidence and honours --fields / --field-search', async () => {
    const r = await run(['describe', '--source', 'demo', '--object', 'Project__c', '--fields', 'relationships']);
    const v = JSON.parse(r.out);
    assert.equal(v.apiName, 'Project__c');
    assert.ok(Array.isArray(v.sharing.internal.evidence));
    assert.ok(v.fields.length > 0 && v.fields.every((f: { referenceTo?: string[] }) => f.referenceTo));
    const none = JSON.parse((await run(['describe', '--source', 'demo', '--object', 'Account', '--fields', 'none'])).out);
    assert.equal(none.fields.length, 0);
    assert.equal((await run(['describe', '--source', 'demo'])).code, 1);
  });

  it('relationships, find-fields, sharing and sharing-report answer from the same model', async () => {
    const rel = JSON.parse((await run(['relationships', '--source', 'demo', '--object', 'Project__c', '--direction', 'incoming', '--hide-audit'])).out);
    assert.ok(rel.incoming.relationships.some((e: { child: string }) => e.child === 'Milestone__c'));
    const find = JSON.parse((await run(['find-fields', '--source', 'demo', '--query', 'Budget'])).out);
    assert.ok(find.fields.some((f: { field: string }) => f.field === 'Budget__c'));
    const sh = JSON.parse((await run(['sharing', '--source', 'demo', '--objects', 'Account,Contact'])).out);
    assert.deepEqual(sh.map((s: { object: string }) => s.object), ['Account', 'Contact']);
    assert.equal((await run(['sharing', '--source', 'demo'])).code, 1);
    const rep = JSON.parse((await run(['sharing-report', '--source', 'demo'])).out);
    assert.ok(rep.internal || rep.counts || Object.keys(rep).length > 0);
  });

  it('diagram prints a mermaid block and rejects an empty seed set', async () => {
    const r = await run(['diagram', '--source', 'demo', '--objects', 'Project__c', '--depth', '1']);
    assert.match(r.out, /```mermaid\nerDiagram/);
    const none = await run(['diagram', '--source', 'demo']);
    assert.equal(none.code, 1);
    assert.match(none.err, /--objects, --layer, or --tag/);
  });

  it('reads an sfdx project offline', async () => {
    const r = await run(['sharing', '--source', 'sfdx', '--path', EXAMPLE, '--objects', 'Project__c']);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out)[0].object, 'Project__c');
  });
});

describe('snapshot and annotate', () => {
  it('snapshot round-trips and annotations persist only with --save', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-skills-'));
    try {
      const snap = path.join(dir, 'm.model.json');
      const saved = await run(['snapshot', '--source', 'demo', '--output', snap]);
      assert.equal(saved.code, 0);
      assert.equal(JSON.parse(saved.out).saved, snap);
      assert.equal((await run(['snapshot', '--source', 'demo'])).code, 1);

      const noSave = await run(['annotate', '--source', 'snapshot', '--path', snap, '--action', 'set-layer', '--name', 'Core', '--objects', 'Account']);
      assert.equal(noSave.code, 1);
      assert.match(noSave.err, /--save/);

      const set = await run(['annotate', '--source', 'snapshot', '--path', snap, '--action', 'set-layer', '--name', 'Core', '--objects', 'Account,Contact', '--color', '#2563eb', '--save', snap]);
      assert.equal(set.code, 0, set.err);
      const tag = await run(['annotate', '--source', 'snapshot', '--path', snap, '--action', 'add-note', '--body', 'hello', '--target-object', 'Account', '--save', snap]);
      assert.equal(tag.code, 0, tag.err);

      const list = JSON.parse((await run(['annotate', '--source', 'snapshot', '--path', snap])).out);
      assert.equal(list.layers[0].name, 'Core');
      assert.equal(list.notes[0].body, 'hello');

      const inLayer = JSON.parse((await run(['objects', '--source', 'snapshot', '--path', snap, '--layer', 'Core'])).out);
      assert.deepEqual(inLayer.objects.map((o: { apiName: string }) => o.apiName).sort(), ['Account', 'Contact']);

      const svgPath = path.join(dir, 'core.svg');
      assert.equal((await run(['export-svg', '--source', 'snapshot', '--path', snap, '--layer', 'Core', '--output', svgPath])).code, 0);
      assert.match(await readFile(svgPath, 'utf8'), /<svg/);

      const auto = await run(['annotate', '--source', 'snapshot', '--path', snap, '--action', 'auto-layer', '--no-apply']);
      assert.equal(auto.code, 0, 'suggest-only needs no --save');
      assert.ok(JSON.parse(auto.out).layers.length > 0);
      const unsaved = await run(['annotate', '--source', 'snapshot', '--path', snap, '--action', 'auto-layer']);
      assert.equal(unsaved.code, 1, 'applying auto-layer needs --save');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('live commands', () => {
  const env = { SF_INSTANCE_URL: 'https://demo.my.salesforce.com', SF_ACCESS_TOKEN: 'secret-token-value' };

  it('loads a live model through the injected fetch with environment credentials', async () => {
    const r = await run(['summary', '--source', 'live', '--objects', 'Account,Project__c'], { env, fetch: demoFetch });
    assert.equal(r.code, 0, r.err);
    assert.ok(JSON.parse(r.out).objects >= 2);
    assert.ok(!r.out.includes('secret-token-value'));
  });

  it('resolves --target-org through the Salesforce CLI hook, and fails without any credentials', async () => {
    const asked: string[] = [];
    const ok = await run(['org-inspect', '--target-org', 'myorg'], {
      env: {},
      fetch: demoFetch,
      resolveOrg: async (org) => {
        asked.push(org);
        return { instanceUrl: env.SF_INSTANCE_URL, accessToken: env.SF_ACCESS_TOKEN };
      },
    });
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(asked, ['myorg']);
    assert.ok(!ok.out.includes('secret-token-value'));
    const none = await run(['org-inspect'], { env: {} });
    assert.equal(none.code, 1);
    assert.match(none.err, /No Salesforce credentials/);
  });

  it('rest-get, soql-run and sosl-run stay read-only and validate their input', async () => {
    const methods: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      methods.push(init?.method ?? 'GET');
      return demoFetch(url, init);
    };
    const rest = await run(['rest-get', '--rest-path', '/services/data/v62.0/limits'], { env, fetch });
    assert.equal(rest.code, 0, rest.err);
    assert.ok(JSON.parse(rest.out).data.DailyApiRequests);
    const evil = await run(['rest-get', '--rest-path', '/services/apexrest/x'], { env, fetch });
    assert.equal(evil.code, 1);
    const del = await run(['soql-run', '--query', 'DELETE FROM Account'], { env, fetch });
    assert.equal(del.code, 1);
    assert.equal((await run(['soql-run'], { env, fetch })).code, 1);
    assert.equal((await run(['sosl-run', '--query', 'SELECT Id FROM Account'], { env, fetch })).code, 1);
    assert.ok(methods.every((m) => m === 'GET'));
  });
});

describe('sf-auth', () => {
  it('rejects org names that could be read as flags', () => {
    for (const bad of ['', ' ', '-x', 'a b', 'a\nb', 'x'.repeat(300)]) assert.throws(() => assertSafeTargetOrg(bad));
    assert.equal(assertSafeTargetOrg(' my-org '), 'my-org');
  });

  it('falls back to show-access-token when display redacts the token', async () => {
    const calls: string[] = [];
    const creds = await sfOrgDisplay('o', async (args) => {
      calls.push(args.slice(0, 3).join(' '));
      return { stdout: JSON.stringify({ result: args.includes('show-access-token') ? { accessToken: 'real' } : { instanceUrl: 'https://x.my.salesforce.com', accessToken: '[REDACTED]' } }) };
    });
    assert.deepEqual(creds, { instanceUrl: 'https://x.my.salesforce.com', accessToken: 'real' });
    assert.equal(calls.length, 2);
  });
});
