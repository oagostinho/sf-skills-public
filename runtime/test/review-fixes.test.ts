// Regression tests for the gaps found in the full-app review: one test per defect, each named for
// the behaviour it protects.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { XMLValidator } from 'fast-xml-parser';
import { runCli } from '../src/cli/index.ts';
import { addNote, autoSuggestLayers, deleteLayer, deleteNote, upsertLayer } from '../src/core/annotations.ts';
import { analyzeDependencies, topologicalOrder } from '../src/core/dependencies.ts';
import { diffModels, formatDiffMarkdown } from '../src/core/diff.ts';
import { generateDataDictionary } from '../src/core/dictionary.ts';
import { exportSchema } from '../src/core/export.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { loadLive, newestApiVersion, normaliseApiVersion } from '../src/core/ingest/live.ts';
import { loadMetadata, modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import type { Field, OrgModel, SObject } from '../src/core/model.ts';
import { SCHEMA_VERSION, buildRelationships, emptySharing } from '../src/core/model.ts';
import { ModelIndex } from '../src/core/query.ts';
import { buildSoql } from '../src/core/soql.ts';
import { loadSnapshot } from '../src/core/store.ts';
import { validateModel } from '../src/core/validate.ts';
import { executeSoql } from '../src/core/workbench.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');

function field(apiName: string, over: Partial<Field> = {}): Field {
  return {
    apiName,
    label: apiName,
    type: 'string',
    custom: apiName.endsWith('__c'),
    required: false,
    unique: false,
    externalId: false,
    calculated: false,
    length: null,
    precision: null,
    scale: null,
    description: null,
    referenceTo: [],
    relationshipName: null,
    childRelationshipName: null,
    relationshipKind: null,
    cascadeDelete: false,
    ...over,
  };
}

const lookup = (apiName: string, to: string, over: Partial<Field> = {}): Field =>
  field(apiName, { type: 'reference', referenceTo: [to], relationshipKind: 'lookup', relationshipName: apiName.replace(/__c$/, '__r'), ...over });
const masterDetail = (apiName: string, to: string): Field =>
  lookup(apiName, to, { relationshipKind: 'masterDetail', required: true, cascadeDelete: true });

function object(apiName: string, fields: Field[] = [], over: Partial<SObject> = {}): SObject {
  return {
    apiName,
    label: apiName,
    kind: apiName.endsWith('__c') ? 'custom' : 'standard',
    custom: apiName.endsWith('__c'),
    namespace: null,
    keyPrefix: null,
    description: null,
    stub: false,
    fieldsLoaded: true,
    sharing: emptySharing(),
    fields: [field('Id', { type: 'id' }), ...fields],
    ...over,
  };
}

function model(objects: SObject[], label = 'test'): ModelIndex {
  const warnings: string[] = [];
  const m: OrgModel = {
    schemaVersion: SCHEMA_VERSION,
    source: { type: 'sfdx', label, capturedAt: '2026-01-01T00:00:00.000Z', location: null, apiVersion: null, synthetic: false },
    objects,
    relationships: [],
    warnings,
  };
  m.relationships = buildRelationships(m.objects, warnings);
  return new ModelIndex(m);
}

describe('live requests', () => {
  it('refuses an apiVersion that would change the request path', async () => {
    assert.equal(normaliseApiVersion('v62.0'), '62.0');
    assert.equal(normaliseApiVersion(undefined), undefined);
    for (const bad of ['62.0/../../apexrest/Evil?x=', '62', '../62.0', '62.0?x', '']) {
      assert.throws(() => normaliseApiVersion(bad), /not a Salesforce API version/);
    }
    const urls: string[] = [];
    const spy: FetchLike = async (url) => {
      urls.push(url);
      return { status: 200, ok: true, text: async () => '{}' };
    };
    const creds = { instanceUrl: 'https://x.my.salesforce.com', accessToken: 't', fetch: spy };
    await assert.rejects(executeSoql({ ...creds, query: 'SELECT Id FROM Account', apiVersion: '62.0/../../apexrest/Evil?x=' }), /not a Salesforce API version/);
    await assert.rejects(loadLive({ ...creds, apiVersion: '62.0/../../apexrest/Evil' }), /not a Salesforce API version/);
    assert.deepEqual(urls, [], 'nothing may be sent with the token before the version is validated');
  });

  it('ignores non-version entries when the org lists its API versions', () => {
    assert.equal(newestApiVersion([{ version: '9.0' }, { version: '62.0' }, { version: '61.0/../x' }, {}]), '62.0');
    assert.throws(() => newestApiVersion([{ version: 'x' }]), /did not list any API versions/);
  });

  it('caps the FieldPermissions read and reports FLS as Unknown instead of paging without end', async () => {
    let flsPages = 0;
    const fetch: FetchLike = async (url) => {
      const u = decodeURIComponent(url);
      const json = (body: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) });
      if (u.endsWith('/sobjects')) return json({ sobjects: [{ name: 'Account', label: 'Account', custom: false }] });
      if (u.endsWith('/composite')) {
        return json({ compositeResponse: [{ referenceId: 'r0', httpStatusCode: 200, body: { fields: [{ name: 'Industry', type: 'picklist', permissionable: true }] } }] });
      }
      if (u.includes('FROM FieldPermissions') || u.includes('/query/next')) {
        flsPages++;
        return json({ records: Array.from({ length: 10 }, () => ({ Field: 'Account.Industry', SobjectType: 'Account', PermissionsRead: true })), nextRecordsUrl: '/services/data/v62.0/query/next' });
      }
      return json({ records: [] });
    };
    const loaded = await loadLive({ instanceUrl: 'https://x.my.salesforce.com', accessToken: 't', apiVersion: '62.0', fetch, maxFlsRows: 30, retryDelayMs: 0 });
    assert.equal(flsPages, 3);
    assert.ok(loaded.warnings.some((w) => /more than 30 FieldPermissions rows/.test(w)));
    const industry = loaded.objects.find((o) => o.apiName === 'Account')!.fields.find((f) => f.apiName === 'Industry')!;
    assert.equal(industry.fls?.status, 'unknown', 'a partial read must not be presented as the full picture');
  });

  it('checks the FLS row budget on a final page, including a single-page result', async () => {
    const load = async (maxFlsRows: number) => loadLive({
      instanceUrl: 'https://demo.my.salesforce.com', accessToken: 'example', apiVersion: '62.0', objects: ['Account'],
      maxFlsRows,
      fetch: async (url, init) => {
        if (!decodeURIComponent(url).includes('FROM FieldPermissions')) return demoFetch(url, init);
        const records = ['Sales', 'Support'].map((name) => ({
          Field: 'Account.Industry', SobjectType: 'Account', PermissionsRead: true, Parent: { Name: name },
        }));
        return { status: 200, ok: true, text: async () => JSON.stringify({ records, done: true }) };
      },
    });
    const fieldSecurity = (model: OrgModel) => new ModelIndex(model).object('Account').fields.find((f) => f.apiName === 'Industry')?.fls;
    const over = await load(1);
    assert.equal(fieldSecurity(over)?.status, 'unknown');
    assert.deepEqual(fieldSecurity(over)?.grants, []);
    assert.match(over.warnings.join(' '), /more than 1 FieldPermissions rows/);
    assert.equal(fieldSecurity(await load(2))?.grants.length, 2);
  });

  it('scopes every FieldPermissions query for a large explicit object selection', async () => {
    const names = Array.from({ length: 151 }, (_, i) => `Object${i}__c`);
    const queriedNames: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      let body: unknown = { records: [] };
      if (u.pathname.endsWith('/sobjects')) body = { sobjects: [...names, 'Unselected__c'].map((name) => ({ name })) };
      if (u.pathname.endsWith('/composite')) {
        const req = JSON.parse(init!.body!).compositeRequest as Array<{ referenceId: string }>;
        body = { compositeResponse: req.map(({ referenceId }) => ({ referenceId, httpStatusCode: 200, body: { fields: [] } })) };
      }
      const query = u.searchParams.get('q') ?? '';
      if (query.includes('FROM FieldPermissions')) {
        assert.match(query, /WHERE SobjectType IN \(/);
        queriedNames.push(...Array.from(query.matchAll(/'([^']+)'/g), (match) => match[1]!));
      }
      return { status: 200, ok: true, text: async () => JSON.stringify(body) };
    };
    const model = await loadLive({ instanceUrl: 'https://demo.my.salesforce.com', accessToken: 'example', apiVersion: '62.0', objects: names, fetch });
    assert.deepEqual(queriedNames.sort(), [...names].sort());
    assert.ok(!model.warnings.some((w) => w.includes('Could not read Field-Level Security')));
  });
});

describe('FLS', () => {
  it('build_soql prefers an exact principal name and says when a name matched several', async () => {
    const grant = (principal: string) => ({ principal, kind: 'profile' as const, read: true, edit: false, ref: 'x' });
    const fls = (...principals: string[]) => ({ permissionable: true, status: 'declared' as const, grants: principals.map(grant) });
    const index = model([
      object('Deal__c', [
        field('Amount__c', { fls: fls('Sales Manager') }),
        field('Stage__c', { fls: fls('Sales', 'Sales Manager') }),
      ]),
    ]);
    const exact = buildSoql(index, { object: 'Deal__c', fields: ['Amount__c', 'Stage__c'], forPrincipal: 'sales' });
    assert.deepEqual(exact.selectedFields, ['Stage__c'], '"sales" is the Sales profile, not every profile containing the word');
    assert.deepEqual(exact.excludedByFls, ['Amount__c']);

    const partial = buildSoql(index, { object: 'Deal__c', fields: ['Amount__c', 'Stage__c'], forPrincipal: 'sal' });
    assert.deepEqual(partial.selectedFields, ['Amount__c', 'Stage__c']);
    assert.ok(partial.warnings.some((w) => /matches 2 principals \(Sales, Sales Manager\)/.test(w)));

    const none = buildSoql(index, { object: 'Deal__c', fields: ['Amount__c'], forPrincipal: 'Nobody' });
    assert.ok(none.warnings.some((w) => /No profile or permission set matching "Nobody"/.test(w)));
  });

  it('offline metadata does not report required or unmentioned standard fields as declared-with-no-access', () => {
    const m = modelFromMetadataFiles(
      [
        { path: 'objects/Account/Account.object-meta.xml', text: '<CustomObject><sharingModel>Private</sharingModel></CustomObject>' },
        { path: 'objects/Account/fields/Industry.field-meta.xml', text: '<CustomField><fullName>Industry</fullName><type>Picklist</type></CustomField>' },
        { path: 'objects/Account/fields/Code__c.field-meta.xml', text: '<CustomField><fullName>Code__c</fullName><type>Text</type><required>true</required></CustomField>' },
        { path: 'objects/Account/fields/Note__c.field-meta.xml', text: '<CustomField><fullName>Note__c</fullName><type>Text</type></CustomField>' },
        { path: 'profiles/Admin.profile-meta.xml', text: '<Profile><fieldPermissions><field>Other__c.X__c</field><readable>true</readable></fieldPermissions></Profile>' },
      ],
      { label: 'x', location: null },
    );
    const fls = Object.fromEntries(m.objects[0]!.fields.map((f) => [f.apiName, f.fls!]));
    assert.equal(fls.Code__c!.status, 'notPermissionable');
    assert.equal(fls.Industry!.status, 'unknown');
    assert.equal(fls.Note__c!.status, 'declared');
    assert.match(fls.Note__c!.note ?? '', /1 Profile\/PermissionSet file/);
  });
});

describe('snapshots', () => {
  it('rejects a snapshot whose objects lack the fields the tools dereference', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-snap-'));
    try {
      const file = path.join(dir, 'bad.json');
      const base = { schemaVersion: SCHEMA_VERSION, source: { label: 'x' }, relationships: [], warnings: [] };
      await writeFile(file, JSON.stringify({ ...base, objects: [{ apiName: 'Account' }] }));
      await assert.rejects(loadSnapshot(file), /objects\[0\] is missing its name, fields or sharing/);
      await writeFile(file, JSON.stringify({ ...base, objects: [], relationships: [{ from: 'A' }] }));
      await assert.rejects(loadSnapshot(file), /relationship is missing/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('diff', () => {
  it('does not report type changes between an SFDX project and the same model read through describe', async () => {
    const diff = diffModels(new ModelIndex(await loadMetadata(EXAMPLE)), new ModelIndex(await loadDemo()));
    const typeRisks = diff.risks.filter((r) => /changed type/.test(r.message));
    assert.deepEqual(typeRisks, []);
  });

  it('still reports a real type change, and treats referenceTo as a set', () => {
    const base = model([object('A__c', [field('X__c', { type: 'Text' }), field('W__c', { type: 'reference', referenceTo: ['P__c', 'Q__c'] })])]);
    const target = model([object('A__c', [field('X__c', { type: 'double' }), field('W__c', { type: 'reference', referenceTo: ['Q__c', 'P__c'] })])]);
    const diff = diffModels(base, target);
    assert.deepEqual(diff.risks.map((r) => r.message), ['Field A__c.X__c changed type from Text to double.']);
  });

  it('treats an object that is only a stub, or has no fields read, as not comparable rather than removed', () => {
    const base = model([object('A__c', [lookup('Owner__c', 'User')]), object('User', [field('Email')]), object('B__c', [field('F__c')])]);
    const target = model([object('A__c', [lookup('Owner__c', 'User')]), object('B__c', [], { fieldsLoaded: false, fields: [] })]);
    const diff = diffModels(base, target);
    assert.deepEqual(diff.objectsRemoved, []);
    assert.equal(diff.summary.fieldsRemoved, 0);
    assert.equal(diff.summary.highRisks, 0);
    assert.deepEqual(diff.notComparable.map((n) => n.apiName), ['B__c', 'User']);
    assert.match(formatDiffMarkdown(diff), /## Not Compared/);
  });

  it('rejects an object filter that names nothing in either model, and lists relationships in Markdown', () => {
    const base = model([object('A__c'), object('P__c')]);
    const target = model([object('A__c', [lookup('P__c', 'P__c')]), object('P__c')]);
    assert.throws(() => diffModels(base, target, { objects: ['Acount'] }), /No object named "Acount" in either model/);
    assert.match(formatDiffMarkdown(diffModels(base, target)), /## Relationships Added\n\n- `A__c\.P__c` -> `P__c` \(lookup\)/);
  });
});

describe('dependencies', () => {
  it('finds every cascade-delete target, including one also reachable by a plain lookup', () => {
    const index = model([
      object('T__c'),
      object('C__c', [masterDetail('T__c', 'T__c')]),
      object('G__c', [masterDetail('C__c', 'C__c'), lookup('T__c', 'T__c')]),
    ]);
    assert.deepEqual(analyzeDependencies(index, 'T__c').impact.cascadeDeleteTargets, ['C__c', 'G__c']);
    assert.deepEqual(analyzeDependencies(index, 'T__c', { includeIndirect: false }).impact.cascadeDeleteTargets, ['C__c', 'G__c']);
  });

  it('keeps parents before children for objects downstream of a cycle', () => {
    const index = model([
      object('A__c', [lookup('B__c', 'B__c')]),
      object('B__c', [lookup('A__c', 'A__c')]),
      object('Z__c', [lookup('A__c', 'A__c')]),
      object('C__c', [lookup('Z__c', 'Z__c')]),
      object('Indep__c'),
    ]);
    const topo = topologicalOrder(index);
    assert.deepEqual(topo.cycles, [['A__c', 'B__c']]);
    assert.deepEqual(topo.levels, [['A__c', 'B__c', 'Indep__c'], ['Z__c'], ['C__c']]);
    assert.deepEqual([...topo.ordered].sort(), ['A__c', 'B__c', 'C__c', 'Indep__c', 'Z__c']);
  });
});

describe('validate', () => {
  it('refuses filters that would check nothing and answer "valid"', () => {
    const index = model([object('A__c', [lookup('Owner__c', 'User')])]);
    assert.throws(() => validateModel(index, { objects: ['user'] }), /Cannot validate User/);
    assert.throws(() => validateModel(index, { rules: ['SF999'] }), /Unknown validation rule\(s\): SF999/);
    assert.equal(validateModel(index, { rules: [' sf001 '] }).valid, true);
  });

  it('checks a system object when it is asked for by name', () => {
    const index = model([object('AccountShare', [], { kind: 'system' })]);
    assert.equal(validateModel(index, { objects: ['AccountShare'] }).objectsChecked, 1);
  });
});

describe('annotations', () => {
  it('keeps notes consistent with layers and does not alias suggestions into the model', () => {
    const index = model([object('A__c')]);
    upsertLayer(index, { name: 'Core', objects: ['A__c'] });
    addNote(index, { id: 'n1', body: 'b', layer: 'Core' });
    upsertLayer(index, { name: 'CORE' });
    assert.equal(index.model.annotations!.notes[0]!.layer, 'CORE');
    deleteLayer(index.model, 'core');
    assert.equal(index.model.annotations!.notes[0]!.layer, undefined);
    assert.equal(deleteNote(index.model, ' n1 '), true);

    upsertLayer(index, { name: 'Custom Objects', description: 'mine', color: '#112233' });
    const suggested = autoSuggestLayers(index, { apply: true });
    suggested[0]!.objects.push('Injected');
    const stored = index.model.annotations!.layers.find((l) => l.name === 'Custom Objects')!;
    assert.deepEqual(stored.objects, ['A__c']);
    assert.equal(stored.description, 'mine');
    assert.equal(stored.color, '#112233');
  });
});

describe('exports', () => {
  const hostile = '<script>alert(1)</script>\n## injected | [x](javascript:1) `c`';

  it('keeps a hostile source label inside the SQL comment', () => {
    const sql = exportSchema(model([object('A__c')], 'lab\nDROP SCHEMA public CASCADE; --'), { format: 'sql' });
    for (const line of sql.split('\n')) assert.doesNotMatch(line, /^DROP/);
  });

  it('uses RESTRICT, not SET NULL, for a required lookup', () => {
    const sql = exportSchema(model([object('P__c'), object('A__c', [lookup('Req__c', 'P__c', { required: true }), lookup('Opt__c', 'P__c')])]), { format: 'sql' });
    assert.match(sql, /FOREIGN KEY \("Req__c"\)[^;]+ON DELETE RESTRICT;/);
    assert.match(sql, /FOREIGN KEY \("Opt__c"\)[^;]+ON DELETE SET NULL;/);
  });

  it('puts a DBML table in one TableGroup and gives groups distinct names', () => {
    const index = model([object('A__c'), object('B__c')]);
    upsertLayer(index, { name: 'My Layer', objects: ['A__c', 'B__c'] });
    upsertLayer(index, { name: 'My-Layer', objects: ['A__c'] });
    upsertLayer(index, { name: 'My_Layer', objects: ['B__c'] });
    const dbml = exportSchema(index, { format: 'dbml' });
    assert.equal(dbml.match(/^TableGroup /gm)?.length, 1);
    assert.equal(dbml.match(/^  A__c$/gm)?.length, 1);
  });

  it('writes SFDX XML only for stored custom fields, with picklist values and correct relationship types', () => {
    const index = model([
      object('P__c'),
      object('User', [lookup('Mentor__c', 'User', { relationshipKind: 'hierarchy' })]),
      object('A__c', [
        lookup('OwnerId', 'User'),
        masterDetail('Parent__c', 'P__c'),
        field('Total__c', { type: 'currency', calculated: true }),
        field('Status__c', { type: 'picklist', length: 255, picklistValues: [{ value: 'New', label: 'New', active: true, defaultValue: true }, { value: 'Old', label: null, active: false, defaultValue: false }] }),
      ]),
    ]);
    const xml = exportSchema(index, { format: 'sfdx-xml' });
    assert.doesNotMatch(xml, /fields\/OwnerId\.field-meta/);
    assert.doesNotMatch(xml, /fields\/Total__c\.field-meta/);
    assert.match(xml, /Not exported: 1 formula \/ roll-up summary field\(s\)[^\n]+A__c\.Total__c/);
    assert.match(xml, /<fullName>Mentor__c<\/fullName>\n  <label>Mentor__c<\/label>\n  <type>Hierarchy<\/type>\n<\/CustomField>/);
    const md = xml.slice(xml.indexOf('fields/Parent__c'), xml.indexOf('fields/Status__c'));
    assert.match(md, /<type>MasterDetail<\/type>/);
    assert.doesNotMatch(md, /<required>|<length>/);
    assert.match(xml, /<type>Picklist<\/type>\n  <valueSet>/);
    assert.match(xml, /<fullName>Old<\/fullName>\n        <default>false<\/default>\n        <isActive>false<\/isActive>/);

    const files = [...xml.matchAll(/<!-- file: ([^\n]+) -->\n([\s\S]*?)(?=\n\n<!--|$)/g)].map((m) => ({ path: m[1]!, text: m[2]!.trim() }));
    for (const f of files) assert.equal(XMLValidator.validate(f.text), true, f.path);
    const back = modelFromMetadataFiles(files, { label: 'rt', location: null });
    const status = back.objects.find((o) => o.apiName === 'A__c')!.fields.find((f) => f.apiName === 'Status__c')!;
    assert.deepEqual(status.picklistValues?.map((v) => [v.value, v.active]), [['New', true], ['Old', false]]);
    assert.deepEqual(back.objects.find((o) => o.apiName === 'User')!.fields.find((f) => f.apiName === 'Mentor__c')!.referenceTo, ['User']);
  });

  it('errors instead of exporting nothing for a stub, and rejects an unknown format', () => {
    const index = model([object('A__c', [lookup('Owner__c', 'User')])]);
    assert.throws(() => exportSchema(index, { format: 'sql', objects: ['User'] }), /User: known only as a relationship target/);
    assert.match(exportSchema(index, { format: 'sql', objects: ['User'], includeStubs: true }), /CREATE TABLE IF NOT EXISTS "salesforce"\."User"/);
    assert.throws(() => exportSchema(index, { format: 'bogus' as never }), /Unknown schema format "bogus"/);
    assert.throws(() => generateDataDictionary(index, { format: 'bogus' as never }), /Unknown data dictionary format/);
  });

  it('escapes free text everywhere in the Markdown dictionary', () => {
    const index = model([object('A__c', [field('F__c', { label: hostile, description: 'a\\|b' })], { label: hostile, description: hostile })], hostile);
    upsertLayer(index, { name: 'L', description: hostile, objects: ['A__c'] });
    addNote(index, { title: hostile, body: hostile });
    addNote(index, { body: hostile, targetObject: 'A__c' });
    const doc = generateDataDictionary(index, { title: hostile });
    // Inside a code span Markdown renders text literally, so only what is outside one can inject.
    const outsideCode = doc.replace(/`[^`\n]*`/g, '``');
    assert.doesNotMatch(outsideCode, /<script/);
    assert.doesNotMatch(outsideCode, /^## injected/m);
    assert.doesNotMatch(outsideCode, /(?<!\\)\]\(javascript:/);
    assert.match(doc, /a\\\\\\\|b/, 'a backslash before a pipe must not un-escape the pipe');
    const row = doc.split('\n').find((l) => l.startsWith('| `F__c`'))!;
    assert.equal(row.split(/(?<!\\)\|/).length, 9, 'the field row keeps its seven cells');
  });

  it('limits the sharing overview to the exported objects and gives HTML the same sections as Markdown', async () => {
    const index = new ModelIndex(await loadDemo());
    upsertLayer(index, { name: 'Billing', objects: ['Invoice__c'] });
    addNote(index, { title: 'Model note', body: 'whole model' });
    const mdDoc = generateDataDictionary(index, { objects: ['Account'] });
    assert.match(mdDoc, /\*\*Objects Included\*\*: 1/);
    assert.match(mdDoc, /\*\*Internal OWD counts\*\*: [A-Za-z]+: 1\n/);
    assert.match(mdDoc, /\*\*Conflicts\*\*: 0/);
    const html = generateDataDictionary(index, { format: 'html', objects: ['Account'], includeMermaid: true });
    assert.match(html, /<h3>Layers<\/h3><ul><li><strong>Billing<\/strong>/);
    assert.match(html, /<strong>Model note<\/strong>: whole model/);
    assert.match(html, /<pre class="mermaid-source">erDiagram/);
  });
});

describe('remaining gaps', () => {
  it('generated SQL can be run twice: constraints are dropped before they are added', () => {
    const sql = exportSchema(model([object('P__c'), object('A__c', [lookup('P__c', 'P__c')])]), { format: 'sql' });
    assert.match(sql, /ALTER TABLE "salesforce"\."A__c" DROP CONSTRAINT IF EXISTS "fk_A__c_P__c", ADD CONSTRAINT "fk_A__c_P__c" FOREIGN KEY/);
  });

  it('a custom setting keeps its type through an sfdx-xml round trip when the source stated it', () => {
    const loaded = modelFromMetadataFiles(
      [{ path: 'objects/Cfg__c/Cfg__c.object-meta.xml', text: '<CustomObject><label>Cfg</label><customSettingsType>List</customSettingsType></CustomObject>' }],
      { label: 'x', location: null },
    );
    assert.equal(loaded.objects[0]!.customSettingsType, 'List');
    const xml = exportSchema(new ModelIndex(loaded), { format: 'sfdx-xml' });
    assert.match(xml, /<customSettingsType>List<\/customSettingsType>/);
    const back = modelFromMetadataFiles([{ path: 'objects/Cfg__c/Cfg__c.object-meta.xml', text: xml.split('\n').slice(1).join('\n') }], { label: 'y', location: null });
    assert.equal(back.objects[0]!.kind, 'customSetting');

    const unknown = exportSchema(model([object('Cfg__c', [], { kind: 'customSetting' })]), { format: 'sfdx-xml' });
    assert.doesNotMatch(unknown, /<customSettingsType>[A-Za-z]+<\/customSettingsType>\n/);
    assert.match(unknown, /the source does not state which/);
  });

  it('an empty root element in a metadata file is read, not skipped', () => {
    const loaded = modelFromMetadataFiles([{ path: 'objects/Empty__c/Empty__c.object-meta.xml', text: '<CustomObject></CustomObject>' }], { label: 'x', location: null });
    assert.deepEqual(loaded.objects.map((o) => o.apiName), ['Empty__c']);
    assert.equal(loaded.warnings.some((w) => /Skipped/.test(w)), false);
  });
});

describe('CLI', () => {
  const run = async (...argv: string[]) => {
    let out = '';
    let err = '';
    const code = await runCli(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) });
    return { code, out, err };
  };

  it('--fail-on gates on warnings and infos, ignores --min-severity, and rejects unknown values', async () => {
    assert.equal((await run('validate', '--source', 'demo', '--fail-on', 'error')).code, 0);
    assert.equal((await run('validate', '--source', 'demo', '--fail-on', 'warning')).code, 2);
    assert.equal((await run('validate', '--source', 'demo', '--fail-on', 'info')).code, 2);
    assert.equal((await run('validate', '--source', 'demo', '--fail-on', 'never')).code, 0);
    assert.equal((await run('validate', '--source', 'demo', '--min-severity', 'error', '--fail-on', 'warning')).code, 2);
    const typo = await run('validate', '--source', 'demo', '--fail-on', 'warn');
    assert.equal(typo.code, 1);
    assert.match(typo.err, /Invalid --fail-on "warn"/);
  });

  it('rejects unknown flags, invalid formats and non-numeric numbers instead of ignoring them', async () => {
    assert.match((await run('validate', '--source', 'demo', '--fail-on-warning')).err, /Unknown flag --fail-on-warning/);
    assert.match((await run('export-schema', '--format', 'bogus')).err, /Invalid --format "bogus"/);
    assert.match((await run('export-dict', '--format', 'bogus')).err, /Invalid --format "bogus"/);
    assert.match((await run('export-svg', '--max-fields', 'abc')).err, /Invalid --max-fields "abc"/);
    assert.match((await run('export-svg', '--max-objects', 'abc')).err, /Invalid --max-objects "abc"/);
    assert.equal((await run('export-schema', '--include-stubs', '--objects', 'Organization')).code, 0);
    assert.equal((await run('export-schema', '--objects', 'Organization')).code, 1);
  });

  it('diff refuses --source/--path and a comparison with no side named', async () => {
    assert.match((await run('diff', '--source', 'sfdx', '--path', EXAMPLE)).err, /does not take --source \/ --path/);
    assert.match((await run('diff')).err, /needs --base-source and\/or --target-source/);
    assert.match((await run('diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--format', 'md')).err, /Invalid --format "md"/);
    const ok = await run('diff', '--base-source', 'sfdx', '--base-path', EXAMPLE, '--target-source', 'demo', '--format', 'markdown');
    assert.equal(ok.code, 0);
    assert.match(ok.out, /^# Model Diff/);
  });
});
