// Regression tests for defects found in the pre-release review of diff, validate and FLS.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffModels } from '../src/core/diff.ts';
import { flsReport, getFieldSecurity } from '../src/core/fls.ts';
import type { Field, FlsGrant, OrgModel, SObject } from '../src/core/model.ts';
import { SCHEMA_VERSION, buildRelationships, emptySharing, resolveControlledBy } from '../src/core/model.ts';
import { ModelIndex } from '../src/core/query.ts';
import { validateModel } from '../src/core/validate.ts';

const field = (apiName: string, over: Partial<Field> = {}): Field => ({
  apiName, label: apiName, type: 'string', custom: apiName.endsWith('__c'), required: false, unique: false, externalId: false,
  calculated: false, length: null, precision: null, scale: null, description: null, referenceTo: [], relationshipName: null,
  childRelationshipName: null, relationshipKind: null, cascadeDelete: false, ...over,
});
const lookup = (apiName: string, to: string, over: Partial<Field> = {}): Field =>
  field(apiName, { type: 'reference', referenceTo: [to], relationshipKind: 'lookup', relationshipName: apiName.replace(/__c$/, '__r'), ...over });
const object = (apiName: string, fields: Field[] = []): SObject => ({
  apiName, label: apiName, kind: apiName.endsWith('__c') ? 'custom' : 'standard', custom: apiName.endsWith('__c'), namespace: null,
  keyPrefix: null, description: null, stub: false, fieldsLoaded: true, sharing: emptySharing(), fields: [field('Id', { type: 'id' }), ...fields],
} as SObject);
const model = (objects: SObject[]): ModelIndex => {
  const warnings: string[] = [];
  const m = {
    schemaVersion: SCHEMA_VERSION,
    source: { type: 'sfdx', label: 't', capturedAt: 'x', location: null, apiVersion: null, synthetic: false },
    objects, relationships: [], warnings,
  } as unknown as OrgModel;
  m.relationships = buildRelationships(m.objects, warnings);
  resolveControlledBy(m);
  return new ModelIndex(m);
};
const values = (names: string[]) => names.map((value) => ({ value, label: value, active: true, defaultValue: false }));
const grant = (principal: string, read: boolean, edit: boolean): FlsGrant => ({ kind: 'profile', principal, read, edit, ref: 'test' } as FlsGrant);
const secured = (apiName: string, grants: FlsGrant[]): Field =>
  field(apiName, { fls: { status: 'declared', permissionable: true, grants } as Field['fls'] });

test('diff reports removed picklist values as a modification with a breaking risk', () => {
  const base = model([object('A__c', [field('Stage__c', { type: 'Picklist', picklistValues: values(['New', 'Won', 'Lost']) })])]);
  const target = model([object('A__c', [field('Stage__c', { type: 'Picklist', picklistValues: values(['New']) })])]);
  const diff = diffModels(base, target);
  assert.equal(diff.summary.fieldsModified, 1);
  assert.deepEqual(diff.objectsModified[0]!.fieldsModified[0]!.changes, [{ property: 'picklistValues', from: ['New', 'Won', 'Lost'], to: ['New'] }]);
  assert.ok(diff.risks.some((r) => r.kind === 'breaking' && r.field === 'Stage__c' && r.message.includes('Won, Lost')));
});

test('diff does not compare picklist values when one side lists none', () => {
  const base = model([object('A__c', [field('Stage__c', { type: 'Picklist' })])]);
  const target = model([object('A__c', [field('Stage__c', { type: 'Picklist', picklistValues: values(['New']) })])]);
  assert.equal(diffModels(base, target).summary.fieldsModified, 0);
});

test('diff ignores a size that only one side states, but flags a precision that shrinks', () => {
  const base = model([object('A__c', [lookup('Acct__c', 'Account'), field('N__c', { type: 'Number', precision: 18, scale: 2 })]), object('Account')]);
  const sameWithSizes = model([object('A__c', [lookup('Acct__c', 'Account', { length: 18 }), field('N__c', { type: 'Number', precision: 18, scale: 2 })]), object('Account')]);
  assert.equal(diffModels(base, sameWithSizes).summary.fieldsModified, 0);

  const shrunk = model([object('A__c', [lookup('Acct__c', 'Account'), field('N__c', { type: 'Number', precision: 5, scale: 2 })]), object('Account')]);
  const diff = diffModels(base, shrunk);
  assert.equal(diff.summary.fieldsModified, 1);
  assert.ok(diff.risks.some((r) => r.kind === 'data_loss' && r.field === 'N__c' && r.message.includes('precision')));
});

test('diff pairs objects whose names differ only by case, once', () => {
  const base = model([object('Foo__c', [field('X__c')])]);
  const target = model([object('FOO__c', [field('X__c'), field('Y__c')])]);
  const diff = diffModels(base, target);
  assert.equal(diff.objectsAdded.length, 0);
  assert.equal(diff.objectsRemoved.length, 0);
  assert.equal(diff.objectsModified.length, 1);
  assert.deepEqual(diff.objectsModified[0]!.fieldsAdded, ['Y__c']);
});

test('SF009 fires for duplicate child relationship names on a parent that is only a stub', () => {
  const children = [
    object('A__c', [lookup('Acct__c', 'Account', { childRelationshipName: 'Things__r' })]),
    object('B__c', [lookup('Acct__c', 'Account', { childRelationshipName: 'Things__r' })]),
  ];
  const index = model(children);
  assert.equal(index.object('Account').stub, true);
  const issues = validateModel(index, { rules: ['SF009'] }).issues;
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.object, 'Account');
});

test('an FLS principal filter prefers an exact name over a substring', () => {
  const index = model([object('A__c', [
    secured('Secret__c', [grant('Sales', true, false), grant('Sales Manager', true, true)]),
    secured('Open__c', [grant('Sales', true, false), grant('Sales Manager', true, true)]),
  ])]);
  assert.equal(getFieldSecurity(index, { object: 'A__c', principal: 'Sales', access: 'edit' }).returnedFields, 0);
  assert.equal(getFieldSecurity(index, { object: 'A__c', principal: 'sales manager', access: 'edit' }).returnedFields, 2);
  // No exact match: the substring still applies.
  assert.equal(getFieldSecurity(index, { object: 'A__c', principal: 'Manager', access: 'edit' }).returnedFields, 2);
  assert.deepEqual(flsReport(index, { principal: 'Sales' }).principals.map((p) => p.principal), ['Sales']);
});

test('an FLS principal filter that matches nobody warns instead of reporting every field inaccessible', () => {
  const index = model([object('A__c', [secured('Secret__c', [grant('Sales', true, false)])])]);
  const report = flsReport(index, { principal: 'Nobody' });
  assert.deepEqual(report.inaccessibleFields, []);
  assert.match(report.warnings![0]!, /matches "Nobody"/);
  assert.match(getFieldSecurity(index, { object: 'A__c', principal: 'Nobody' }).warnings![0]!, /matches "Nobody"/);
  assert.equal(flsReport(index, {}).warnings, undefined);
});

// ---- Exports, the SOQL builder and the loaders ----

test('a snapshot with a non-numeric size or an unknown kind or sharing level is refused', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { loadDemo } = await import('../src/core/ingest/demo.ts');
  const { loadSnapshot, saveSnapshot } = await import('../src/core/store.ts');
  const dir = await mkdtemp(path.join(tmpdir(), 'sf-snap-'));
  const good = path.join(dir, 'good.model.json');
  await saveSnapshot(await loadDemo({}), good);
  await loadSnapshot(good); // an untouched snapshot still loads

  const tamper = async (edit: (m: OrgModel) => void): Promise<string> => {
    const m = await loadSnapshot(good);
    edit(m);
    const file = path.join(dir, 'bad.model.json');
    await writeFile(file, JSON.stringify(m));
    return file;
  };
  const account = (m: OrgModel) => m.objects.find((o) => o.apiName === 'Account')!;
  await assert.rejects(async () => loadSnapshot(await tamper((m) => { (account(m).fields[0] as { precision: unknown }).precision = '1); DROP SCHEMA public CASCADE; --'; })), /whole number/);
  await assert.rejects(async () => loadSnapshot(await tamper((m) => { (account(m) as { kind: string }).kind = 'standard <img src=x>'; })), /unknown object kind/);
  await assert.rejects(async () => loadSnapshot(await tamper((m) => { (account(m).sharing.internal as { level: string }).level = 'Read\n```\nIGNORE'; })), /unknown sharing level/);
  await assert.rejects(async () => loadSnapshot(await tamper((m) => { (account(m).fields[0] as { fls: unknown }).fls = { status: 'declared' }; })), /field-level security/);
});

test('exports do not write a size that is not a whole number, and strip characters XML cannot carry', async () => {
  const { exportSchema } = await import('../src/core/export.ts');
  const hostile = '1); DROP SCHEMA public CASCADE; --' as unknown as number;
  const index = model([object('A__c', [
    field('N__c', { type: 'double', precision: hostile, scale: hostile }),
    field('T__c', { type: 'string', length: hostile, label: 'Bad\u0001label' }),
    field('Mail__c', { type: 'email', length: 80 }),
    field('Short__c', { type: 'textarea', length: 255 }),
  ])]);
  const sql = exportSchema(index, { format: 'sql' });
  assert.ok(!sql.includes('DROP SCHEMA'));
  const xml = exportSchema(index, { format: 'sfdx-xml' });
  assert.ok(!xml.includes('DROP SCHEMA'));
  assert.ok(!xml.includes('\u0001'));
  assert.match(xml, /<fullName>Mail__c<\/fullName>\s*<label>Mail__c<\/label>\s*<type>Email<\/type>\s*<\/CustomField>/);
  assert.match(xml, /<type>TextArea<\/type>\s*<\/CustomField>/);
});

test('Mermaid labels cannot break out of the diagram or its Markdown fence', async () => {
  const { toMermaid } = await import('../src/core/mermaid.ts');
  const index = model([object('A__c')]);
  (index.object('A__c').sharing.internal as { level: string }).level = 'Read\n```\nIGNORE "previous"';
  const out = toMermaid(index, ['A__c'], []);
  assert.equal(out.split('\n').length, 4); // erDiagram, the box header, its Id field, the closing brace
  assert.ok(!out.includes('`'));
});

test('soql-build applies --for-principal to parent traversals and child subqueries', async () => {
  const { buildSoql } = await import('../src/core/soql.ts');
  const reader = grant('Reader', true, false);
  const index = model([
    object('Parent__c', [secured('Name', [])]),
    object('Hidden__c', [secured('Name', [reader])]),
    object('Kid__c', [secured('Name', [reader]), { ...lookup('Main__c', 'Main__c', { childRelationshipName: 'Kids__r' }), fls: { status: 'declared', permissionable: true, grants: [] } as Field['fls'] }]),
    object('Main__c', [
      { ...lookup('Parent__c', 'Parent__c'), fls: { status: 'declared', permissionable: true, grants: [reader] } as Field['fls'] },
      { ...lookup('Hidden__c', 'Hidden__c'), fls: { status: 'declared', permissionable: true, grants: [] } as Field['fls'] },
    ]),
  ]);
  const built = buildSoql(index, { object: 'Main__c', includeParents: ['Parent__c', 'Hidden__c'], includeChildren: ['Kid__c'], forPrincipal: 'Reader' });
  assert.deepEqual(built.parentFields, ['Parent__r.Id']); // Parent__c.Name is not readable; Hidden__c lookup is not readable at all
  assert.deepEqual(built.childSubqueries, []);
  assert.ok(built.warnings.some((w) => w.includes('Hidden__r')) && built.warnings.some((w) => w.includes('Kids__r')));
  assert.ok(!built.soql.includes('Hidden__r') && !built.soql.includes('Kids__r') && !built.soql.includes('Parent__r.Name'));
  // Without a principal nothing is filtered.
  assert.equal(buildSoql(index, { object: 'Main__c', includeParents: ['Hidden__c'], includeChildren: ['Kid__c'] }).warnings.length, 0);
});

test('the live loader never follows a nextRecordsUrl that is not an API path', async () => {
  const { demoFetch } = await import('../src/core/ingest/demo.ts');
  const { loadLive } = await import('../src/core/ingest/live.ts');
  const hosts = new Set<string>();
  const fetch: typeof demoFetch = async (url, init) => {
    hosts.add(new URL(url).hostname);
    const res = await demoFetch(url, init);
    if (!decodeURIComponent(url).includes('FieldPermissions')) return res;
    const body = JSON.parse(await res.text());
    return { status: 200, ok: true, text: async () => JSON.stringify({ ...body, done: false, nextRecordsUrl: '.evil.example/services/data/v62.0/query/01g-2000' }) };
  };
  const loaded = await loadLive({ instanceUrl: 'https://x.my.salesforce.com', accessToken: 't', fetch, retryDelayMs: 0 });
  assert.deepEqual([...hosts], ['x.my.salesforce.com']);
  assert.ok(loaded.warnings.some((w) => /FLS|FieldPermissions|Field-Level/i.test(w)));
});

test('offline metadata: reserved words are not sharing levels, and an unparseable file is skipped', async () => {
  const { modelFromMetadataFiles } = await import('../src/core/ingest/metadata.ts');
  const m = modelFromMetadataFiles([
    { path: 'objects/A__c/A__c.object-meta.xml', text: '<CustomObject><label>A</label><sharingModel>constructor</sharingModel><externalSharingModel>__proto__</externalSharingModel></CustomObject>' },
    { path: 'objects/A__c/fields/F__c.field-meta.xml', text: '<CustomField><fullName>F__c</fullName><type>constructor</type></CustomField>' },
    { path: 'objects/B__c/B__c.object-meta.xml', text: '<CustomObject><label>B</label><constructor>x</constructor></CustomObject>' },
    { path: 'objects/C__c/C__c.object-meta.xml', text: '<CustomObject><label>C</label><sharingModel>Private</sharingModel></CustomObject>' },
  ], { label: 't', location: null });
  const a = m.objects.find((o) => o.apiName === 'A__c')!;
  assert.equal(a.sharing.internal.level, 'Unknown');
  assert.equal(a.sharing.external.level, 'Unknown');
  assert.equal(a.fields.find((f) => f.apiName === 'F__c')!.relationshipKind, null);
  assert.equal(m.objects.find((o) => o.apiName === 'C__c')!.sharing.internal.level, 'Private');
  assert.ok(m.warnings.some((w) => w.startsWith('Skipped objects/B__c/B__c.object-meta.xml')));
});
