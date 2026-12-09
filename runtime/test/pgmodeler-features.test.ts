// Unit & integration tests for pgModeler-inspired features:
// annotations (layers/tags/notes), diff/partial-diff, validation (SF001-SF013),
// dependencies/references & topological ordering, data dictionary, SVG ER export,
// forward-engineering schema export (SQL/DBML/SFDX XML), and headless CLI.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { XMLValidator } from 'fast-xml-parser';
import {
  addNote,
  autoSuggestLayers,
  deleteLayer,
  deleteNote,
  deleteTag,
  upsertLayer,
  upsertTag,
  validateHexColor,
} from '../src/core/annotations.ts';
import { analyzeDependencies, topologicalOrder } from '../src/core/dependencies.ts';
import { diffModels, formatDiffMarkdown } from '../src/core/diff.ts';
import { generateDataDictionary } from '../src/core/dictionary.ts';
import { exportSchema } from '../src/core/export.ts';
import { loadDemo } from '../src/core/ingest/demo.ts';
import { modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import type { Field, OrgModel, Relationship, SObject } from '../src/core/model.ts';
import { SCHEMA_VERSION, emptySharing, resolveControlledBy } from '../src/core/model.ts';
import { ModelIndex, filterObjects } from '../src/core/query.ts';
import { evidence, reconcile } from '../src/core/sharing.ts';
import { loadSnapshot, saveSnapshot } from '../src/core/store.ts';
import { toSvgDiagram } from '../src/core/svg.ts';
import { ALL_VALIDATION_RULES, validateModel } from '../src/core/validate.ts';
import { runCli } from '../src/cli/index.ts';

const exec = promisify(execFile);

function makeField(apiName: string, extra: Partial<Field> = {}): Field {
  return {
    apiName,
    label: apiName,
    type: 'string',
    custom: apiName.endsWith('__c'),
    required: false,
    unique: false,
    externalId: false,
    calculated: false,
    length: 80,
    precision: null,
    scale: null,
    description: null,
    referenceTo: [],
    relationshipName: null,
    childRelationshipName: null,
    relationshipKind: null,
    cascadeDelete: false,
    ...extra,
  };
}

function makeObject(apiName: string, extra: Partial<SObject> = {}): SObject {
  const sharing = emptySharing();
  sharing.internal = reconcile([evidence('metadataXml', 'Private', 'test')]);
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
    sharing,
    fields: [makeField('Id', { type: 'id', required: false }), makeField('Name', { required: true })],
    ...extra,
  };
}

function makeModel(objects: SObject[], relationships: Relationship[], label = 'Synthetic'): OrgModel {
  const model: OrgModel = {
    schemaVersion: SCHEMA_VERSION,
    source: {
      type: 'demo',
      label,
      capturedAt: '2026-11-20T00:00:00.000Z',
      location: null,
      apiVersion: '68.0',
      synthetic: true,
    },
    objects,
    relationships,
    warnings: [],
  };
  resolveControlledBy(model);
  return model;
}

describe('annotations.ts (layers, tags, notes)', () => {
  it('supports layer/tag/note CRUD, color validation, filtering, autoSuggestLayers, and snapshot persistence', async () => {
    const index = new ModelIndex(await loadDemo());

    assert.equal(validateHexColor(' #1D4ED8 '), '#1d4ed8');
    assert.throws(() => validateHexColor('red'), /Invalid hex color/);
    assert.throws(() => validateHexColor('#12345'), /Invalid hex color/);

    const layer = upsertLayer(index, {
      name: 'Revenue',
      color: '#2563eb',
      description: 'Core revenue objects',
      objects: ['account', 'Opportunity', 'Invoice__c'],
    });
    assert.deepEqual(layer.objects, ['Account', 'Invoice__c', 'Opportunity']);

    upsertLayer(index, { name: 'Revenue', mode: 'add', objects: ['Project__c'] });
    upsertLayer(index, { name: 'Revenue', mode: 'remove', objects: ['Opportunity'] });
    assert.deepEqual(index.model.annotations?.layers[0]?.objects, ['Account', 'Invoice__c', 'Project__c']);

    const tag = upsertTag(index, {
      name: 'PII',
      color: '#dc2626',
      objects: ['Contact', 'Account', 'Lead'],
    });
    assert.equal(tag.color, '#dc2626');

    const note = addNote(index, {
      title: 'Contact Sharing',
      body: 'Check Organization vs EntityDefinition.',
      targetObject: 'contact',
      layer: 'Revenue',
    });
    assert.equal(note.targetObject, 'Contact');
    assert.equal(note.id, 'note-1');

    const filteredByLayer = filterObjects(index, { layer: 'revenue' }).map((o) => o.apiName);
    assert.deepEqual(filteredByLayer, ['Account', 'Invoice__c', 'Project__c']);

    const filteredBoth = filterObjects(index, { layer: 'revenue', tag: 'pii' }).map((o) => o.apiName);
    assert.deepEqual(filteredBoth, ['Account']);

    const suggested = autoSuggestLayers(index, { apply: true });
    assert.ok(suggested.some((l) => l.name === 'Standard Sales'));
    assert.ok(suggested.some((l) => l.name === 'Custom Objects'));
    assert.ok(suggested.some((l) => l.name.startsWith('Package: billing')));

    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-ann-'));
    try {
      const snapPath = path.join(dir, 'annotated.model.json');
      await saveSnapshot(index.model, snapPath);
      const reloaded = await loadSnapshot(snapPath);
      assert.equal(reloaded.annotations?.tags.length, 1);
      assert.equal(reloaded.annotations?.notes[0]?.targetObject, 'Contact');

      // Corrupt annotations in snapshot must be rejected
      const badPath = path.join(dir, 'bad-ann.model.json');
      await writeFile(badPath, JSON.stringify({ ...reloaded, annotations: { layers: 'bad' } }), 'utf8');
      await assert.rejects(() => loadSnapshot(badPath), /invalid annotations/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    assert.equal(deleteNote(index.model, 'note-1'), true);
    assert.equal(deleteTag(index.model, 'PII'), true);
    assert.equal(deleteLayer(index.model, 'Revenue'), true);
    assert.equal(deleteLayer(index.model, 'MissingLayer'), false);
  });
});

describe('dependencies.ts (dependencies, references, topological order)', () => {
  it('computes direct/indirect dependencies, cascade-delete & sharing blast radius, and topological levels', async () => {
    const index = new ModelIndex(await loadDemo());
    const accDeps = analyzeDependencies(index, 'Account', { hideAudit: true, maxDepth: 4 });

    assert.ok(accDeps.impact.cascadeDeleteTargets.includes('Contact'));
    assert.ok(accDeps.impact.cascadeDeleteTargets.includes('Opportunity'));
    assert.ok(accDeps.impact.sharingControlledChildren.includes('Contact'));
    assert.ok(accDeps.references.direct.some((r) => r.object === 'Project__c'));
    assert.ok(accDeps.references.indirect.some((r) => r.object === 'Milestone__c' && r.depth === 2));

    const projDeps = analyzeDependencies(index, 'Milestone__c', { hideAudit: true });
    assert.ok(projDeps.dependencies.direct.some((d) => d.object === 'Project__c'));
    assert.ok(projDeps.dependencies.indirect.some((d) => d.object === 'Account' && d.depth === 2));

    const topo = topologicalOrder(index, {
      objects: ['Account', 'Project__c', 'Milestone__c', 'Region__c'],
      hideAudit: true,
    });
    assert.deepEqual(topo.cycles, []);
    const pos = new Map(topo.ordered.map((n, i) => [n, i]));
    assert.ok(pos.get('Account')! < pos.get('Project__c')!);
    assert.ok(pos.get('Region__c')! < pos.get('Project__c')!);
    assert.ok(pos.get('Project__c')! < pos.get('Milestone__c')!);
  });

  it('detects cycles in topologicalOrder and places all selected objects once', () => {
    const a = makeObject('ObjA__c');
    const b = makeObject('ObjB__c');
    const rels: Relationship[] = [
      { from: 'ObjA__c', field: 'B__c', to: 'ObjB__c', kind: 'lookup', polymorphic: false, selfReference: false, required: false, cascadeDelete: false, relationshipName: 'B__r', childRelationshipName: null },
      { from: 'ObjB__c', field: 'A__c', to: 'ObjA__c', kind: 'lookup', polymorphic: false, selfReference: false, required: false, cascadeDelete: false, relationshipName: 'A__r', childRelationshipName: null },
    ];
    const topo = topologicalOrder(new ModelIndex(makeModel([a, b], rels)));
    assert.deepEqual(topo.cycles, [['ObjA__c', 'ObjB__c']]);
    assert.deepEqual([...topo.ordered].sort(), ['ObjA__c', 'ObjB__c']);
  });
});

describe('validate.ts (SF001-SF013)', () => {
  it('detects all structural and sharing rules SF001-SF013 and supports severity/rule filters', () => {
    const objs: SObject[] = [];
    const rels: Relationship[] = [];

    // SF001 (self MD) + SF002 (>2 MDs) + SF010 (permissive custom OWD) + SF012 (undocumented custom) + SF013 (req custom lookup no cascade) + SF014/SF015 (FLS)
    const badCustom = makeObject('Overloaded__c', {
      fields: [
        makeField('Id', { type: 'id' }),
        makeField('SelfMD__c', { type: 'reference', referenceTo: ['Overloaded__c'], relationshipKind: 'masterDetail', required: true, cascadeDelete: true }),
        makeField('P1__c', { type: 'reference', referenceTo: ['Parent1__c'], relationshipKind: 'masterDetail', required: true, cascadeDelete: true }),
        makeField('P2__c', { type: 'reference', referenceTo: ['Parent2__c'], relationshipKind: 'masterDetail', required: true, cascadeDelete: true }),
        makeField('ReqLookup__c', {
          type: 'reference',
          referenceTo: ['Parent1__c'],
          relationshipKind: 'lookup',
          required: true,
          cascadeDelete: false,
          fls: {
            permissionable: true,
            status: 'declared',
            grants: [{ principal: 'Std', kind: 'profile', read: false, edit: true, ref: 'test' }],
          },
        }),
        makeField('HiddenCustom__c', {
          fls: { permissionable: true, status: 'declared', grants: [] },
        }),
      ],
    });
    badCustom.sharing.internal = reconcile([evidence('metadataXml', 'ReadWrite', 'Overloaded.object-meta.xml')]);
    objs.push(badCustom);

    // SF003 (MD depth > 3): L1 <- L2 <- L3 <- L4 <- L5
    for (let i = 1; i <= 5; i++) {
      const o = makeObject(`L${i}__c`, { description: `Level ${i}` });
      if (i > 1) {
        o.sharing.internal = reconcile([evidence('metadataXml', 'ControlledByParent', `L${i}.xml`)]);
        rels.push({
          from: `L${i}__c`,
          field: `L${i - 1}__c`,
          to: `L${i - 1}__c`,
          kind: 'masterDetail',
          polymorphic: false,
          selfReference: false,
          required: true,
          cascadeDelete: true,
          relationshipName: `L${i - 1}__r`,
          childRelationshipName: `Children__r`,
        });
      }
      objs.push(o);
    }

    // SF004 (MD cycle: CycA <-> CycB)
    const cycA = makeObject('CycA__c', { description: 'A' });
    const cycB = makeObject('CycB__c', { description: 'B' });
    objs.push(cycA, cycB);
    rels.push(
      { from: 'CycA__c', field: 'B__c', to: 'CycB__c', kind: 'masterDetail', polymorphic: false, selfReference: false, required: true, cascadeDelete: true, relationshipName: 'B__r', childRelationshipName: null },
      { from: 'CycB__c', field: 'A__c', to: 'CycA__c', kind: 'masterDetail', polymorphic: false, selfReference: false, required: true, cascadeDelete: true, relationshipName: 'A__r', childRelationshipName: null },
    );

    // SF005 (ControlledByParent with no parent)
    const orphanCbp = makeObject('OrphanCbp__c', { description: 'orphan' });
    orphanCbp.sharing.internal = reconcile([evidence('metadataXml', 'ControlledByParent', 'orphan.xml')]);
    objs.push(orphanCbp);

    // SF006 (conflict) + SF009 (duplicate childRelationshipName on Parent1__c)
    const p1 = makeObject('Parent1__c', { description: 'p1', fieldsLoaded: false });
    p1.sharing.internal = reconcile([
      evidence('organization', 'ControlledByParent', 'Org'),
      evidence('entityDefinition', 'ReadWrite', 'ED'),
    ]);
    const p2 = makeObject('Parent2__c', { description: 'p2' });
    p2.sharing.internal = emptySharing().internal; // SF008 unknown internal sharing
    objs.push(p1, p2);

    // Stub target for SF007
    const stubTarget = makeObject('MissingTarget__c', { stub: true, fieldsLoaded: false, fields: [] });
    objs.push(stubTarget);

    rels.push(
      { from: 'Overloaded__c', field: 'SelfMD__c', to: 'Overloaded__c', kind: 'masterDetail', polymorphic: false, selfReference: true, required: true, cascadeDelete: true, relationshipName: 'SelfMD__r', childRelationshipName: null },
      { from: 'Overloaded__c', field: 'P1__c', to: 'Parent1__c', kind: 'masterDetail', polymorphic: false, selfReference: false, required: true, cascadeDelete: true, relationshipName: 'P1__r', childRelationshipName: 'SharedChildren__r' },
      { from: 'Overloaded__c', field: 'P2__c', to: 'Parent2__c', kind: 'masterDetail', polymorphic: false, selfReference: false, required: true, cascadeDelete: true, relationshipName: 'P2__r', childRelationshipName: 'B__r' },
      { from: 'Overloaded__c', field: 'ReqLookup__c', to: 'Parent1__c', kind: 'lookup', polymorphic: false, selfReference: false, required: true, cascadeDelete: false, relationshipName: 'ReqLookup__r', childRelationshipName: 'SharedChildren__r' },
      { from: 'Parent2__c', field: 'Missing__c', to: 'MissingTarget__c', kind: 'lookup', polymorphic: false, selfReference: false, required: false, cascadeDelete: false, relationshipName: 'Missing__r', childRelationshipName: null },
    );

    const report = validateModel(new ModelIndex(makeModel(objs, rels)));
    assert.equal(report.valid, false);
    const seenRules = new Set(report.issues.map((i) => i.rule));
    for (const rule of ALL_VALIDATION_RULES) {
      assert.ok(seenRules.has(rule), `expected rule ${rule} to fire`);
    }

    const errorsOnly = validateModel(new ModelIndex(makeModel(objs, rels)), { minSeverity: 'error' });
    assert.ok(errorsOnly.issues.every((i) => i.severity === 'error'));
    assert.equal(errorsOnly.summary.warnings, 0);

    const sf001Only = validateModel(new ModelIndex(makeModel(objs, rels)), { rules: ['SF001'] });
    assert.ok(sf001Only.issues.every((i) => i.rule === 'SF001'));
  });
});

describe('diff.ts (full and partial diff)', () => {
  it('detects added, removed, modified objects/fields/relationships and security-widening OWD drift', () => {
    const baseAcc = makeObject('Account', {
      fields: [
        makeField('Id', { type: 'id' }),
        makeField('Name', { required: true }),
        makeField('Legacy__c', { length: 100 }),
        makeField('OwnerId', { type: 'reference', referenceTo: ['User'] }),
      ],
    });
    baseAcc.sharing.internal = reconcile([evidence('metadataXml', 'Private', 'base')]);

    const baseRemoved = makeObject('OldThing__c');

    const targetAcc = makeObject('Account', {
      fields: [
        makeField('Id', { type: 'id' }),
        makeField('Name', { required: true }),
        makeField('Legacy__c', { length: 40 }),
        makeField('NewRequired__c', { required: true }),
        makeField('OwnerId', { type: 'reference', referenceTo: ['User', 'Group'] }),
      ],
    });
    targetAcc.sharing.internal = reconcile([evidence('metadataXml', 'ReadWrite', 'target')]);
    const targetAdded = makeObject('NewThing__c');
    targetAdded.sharing.internal = reconcile([evidence('metadataXml', 'FullAccess', 'target')]);

    const baseIdx = new ModelIndex(makeModel([baseAcc, baseRemoved], [], 'Base'));
    const targetIdx = new ModelIndex(makeModel([targetAcc, targetAdded], [], 'Target'));

    const fullDiff = diffModels(baseIdx, targetIdx, { ignoreAuditFields: true });
    assert.equal(fullDiff.summary.objectsAdded, 1);
    assert.equal(fullDiff.summary.objectsRemoved, 1);
    assert.equal(fullDiff.summary.objectsModified, 1);
    assert.equal(fullDiff.summary.widenedSharing, 1);
    assert.ok(fullDiff.risks.some((r) => r.kind === 'security' && r.object === 'Account'));
    assert.ok(fullDiff.risks.some((r) => r.kind === 'data_loss' && r.field === 'Legacy__c'));
    assert.ok(fullDiff.risks.some((r) => r.kind === 'breaking' && r.object === 'OldThing__c'));
    assert.equal(fullDiff.objectsModified[0]?.fieldsModified.some((f) => f.field === 'OwnerId'), false);

    const partialDiff = diffModels(baseIdx, targetIdx, { objects: ['Account'] });
    assert.equal(partialDiff.summary.objectsAdded, 0);
    assert.equal(partialDiff.summary.objectsRemoved, 0);
    assert.equal(partialDiff.summary.objectsModified, 1);

    const md = formatDiffMarkdown(fullDiff);
    assert.match(md, /# Model Diff: Base \(demo\) -> Target \(demo\)/);
    assert.match(md, /Sharing \(internal\): `Private` -> `ReadWrite` \*\*\(widened\)\*\*/);
  });
});

describe('dictionary.ts, svg.ts, export.ts & cli', () => {
  it('generates XSS-safe HTML and Markdown data dictionaries', async () => {
    const evilObj = makeObject('Evil__c', {
      label: '<script>alert(1)</script>',
      description: 'Desc & "quotes"',
      fields: [makeField('Id', { type: 'id' }), makeField('X__c', { label: '<img src=x onerror=alert(1)>' })],
    });
    const idx = new ModelIndex(makeModel([evilObj], []));
    upsertTag(idx, { name: 'Alert<Tag>', color: '#dc2626', objects: ['Evil__c'] });
    upsertLayer(idx, { name: 'Core<Layer>', objects: ['Evil__c'] });
    addNote(idx, { title: 'Note<b>1</b>', body: 'Check <script>', targetObject: 'Evil__c' });

    const html = generateDataDictionary(idx, { format: 'html', title: 'Dict <Test>' });
    assert.match(html, /^<!DOCTYPE html>/);
    assert.equal(html.includes('<script>'), false);
    assert.equal(html.includes('<img src=x'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    const demoIdx = new ModelIndex(await loadDemo());
    const md = generateDataDictionary(demoIdx, {
      format: 'markdown',
      objects: ['Project__c', 'Milestone__c'],
      includeMermaid: true,
    });
    assert.match(md, /```mermaid\nerDiagram/);
    assert.match(md, /## Project__c/);
    assert.match(md, /## Milestone__c/);
  });

  it('generates valid XML SVG diagrams with layers, tags, OWD badges, and light/dark themes', async () => {
    const index = new ModelIndex(await loadDemo());
    upsertLayer(index, { name: 'Delivery', color: '#2563eb', objects: ['Project__c', 'Milestone__c'] });
    upsertTag(index, { name: 'KeyEntity', color: '#059669', objects: ['Project__c'] });

    const rels = index.model.relationships.filter(
      (r) => r.from === 'Milestone__c' && r.to === 'Project__c',
    );
    const lightSvg = toSvgDiagram(index, ['Project__c', 'Milestone__c'], rels, { theme: 'light' });
    assert.equal(XMLValidator.validate(lightSvg), true);
    assert.match(lightSvg, /Delivery/);
    assert.match(lightSvg, /#059669/);
    assert.match(lightSvg, /OWD ReadWrite/);

    const darkSvg = toSvgDiagram(index, ['Project__c', 'Milestone__c'], rels, { theme: 'dark', fields: 'all' });
    assert.equal(XMLValidator.validate(darkSvg), true);
    assert.match(darkSvg, /#0f172a/);

    // XML escaping check
    const evilObj = makeObject('Weird__c', {
      fields: [makeField('Id', { type: 'id' }), makeField('A&B<C>', { type: 'string' })],
    });
    const evilIdx = new ModelIndex(makeModel([evilObj], []));
    const evilSvg = toSvgDiagram(evilIdx, ['Weird__c'], [], { fields: 'all' });
    assert.equal(XMLValidator.validate(evilSvg), true);
  });

  it('forward-engineers PostgreSQL SQL, DBML, and valid SFDX XML', async () => {
    const index = new ModelIndex(await loadDemo());
    upsertLayer(index, { name: 'Billing', objects: ['Invoice__c', 'Invoice_Line__c'] });

    const sql = exportSchema(index, {
      format: 'sql',
      objects: ['Account', 'Invoice__c', 'Invoice_Line__c'],
      schemaName: 'sf_mirror',
    });
    assert.match(sql, /CREATE SCHEMA IF NOT EXISTS "sf_mirror";/);
    assert.ok(sql.indexOf('CREATE TABLE IF NOT EXISTS "sf_mirror"."Invoice__c"') < sql.indexOf('CREATE TABLE IF NOT EXISTS "sf_mirror"."Invoice_Line__c"'));
    assert.match(sql, /FOREIGN KEY \("Invoice__c"\) REFERENCES "sf_mirror"\."Invoice__c" \("Id"\) ON DELETE CASCADE/);
    assert.throws(() => exportSchema(index, { format: 'sql', schemaName: 'bad; DROP TABLE x;' }), /Invalid PostgreSQL schema name/);

    const dbml = exportSchema(index, {
      format: 'dbml',
      objects: ['Account', 'Invoice__c', 'Invoice_Line__c'],
    });
    assert.match(dbml, /Table Invoice_Line__c/);
    assert.match(dbml, /Ref: Invoice_Line__c\.Invoice__c > Invoice__c\.Id \[delete: cascade\]/);
    assert.match(dbml, /TableGroup Billing/);

    const xmlBundle = exportSchema(index, {
      format: 'sfdx-xml',
      objects: ['Invoice__c', 'Invoice_Line__c'],
    });
    const xmlDocs = xmlBundle.split(/<!-- file: [^\n]+\n/).filter((s) => s.trim().length > 0);
    assert.ok(xmlDocs.length >= 2);
    for (const doc of xmlDocs) {
      assert.equal(XMLValidator.validate(doc.trim()), true);
    }

    // Round-trip check with modelFromMetadataFiles
    const metaFiles = [...xmlBundle.matchAll(/<!-- file: ([^\n]+) -->\n([\s\S]*?)(?=\n<!-- file:|$)/g)].map(
      (m) => ({ path: m[1]!, text: m[2]!.trim() }),
    );
    const reparsed = modelFromMetadataFiles(metaFiles, { label: 'RoundTrip', location: null });
    assert.ok(reparsed.objects.some((o) => o.apiName === 'Invoice__c'));
  });

  it('headless CLI runs validate, diff, dependencies, export-dict, export-svg, and export-schema', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-cli-'));
    try {
      let stdout = '';
      let stderr = '';
      const codeOk = await runCli(['validate', '--source', 'demo', '--fail-on', 'error'], {
        stdout: (s) => (stdout += s),
        stderr: (s) => (stderr += s),
      });
      assert.equal(codeOk, 0, stderr);
      assert.equal(JSON.parse(stdout).valid, true);

      // Fail-on warning returns exit code 2 on demo org (Contact conflict warning)
      const codeWarn = await runCli(['validate', '--source', 'demo', '--fail-on', 'warning'], {
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(codeWarn, 2);

      const svgPath = path.join(dir, 'erd.svg');
      const sqlPath = path.join(dir, 'schema.sql');
      const htmlPath = path.join(dir, 'dict.html');
      const diffPath = path.join(dir, 'diff.md');

      assert.equal(await runCli(['export-svg', '--source', 'demo', '--objects', 'Project__c,Milestone__c', '--output', svgPath]), 0);
      assert.equal(XMLValidator.validate(await readFile(svgPath, 'utf8')), true);

      assert.equal(await runCli(['export-schema', '--source', 'demo', '--format', 'sql', '--objects', 'Account,Project__c', '--output', sqlPath]), 0);
      assert.match(await readFile(sqlPath, 'utf8'), /CREATE TABLE/);

      assert.equal(await runCli(['export-dict', '--source', 'demo', '--format', 'html', '--objects', 'Account', '--output', htmlPath]), 0);
      assert.match(await readFile(htmlPath, 'utf8'), /<!DOCTYPE html>/);

      assert.equal(await runCli(['diff', '--base-source', 'demo', '--target-source', 'demo', '--format', 'markdown', '--output', diffPath]), 0);
      assert.match(await readFile(diffPath, 'utf8'), /# Model Diff:/);

      let depOut = '';
      assert.equal(
        await runCli(['dependencies', '--source', 'demo', '--object', 'Account', '--hide-audit'], {
          stdout: (s) => (depOut += s),
        }),
        0,
      );
      assert.equal(JSON.parse(depOut).object, 'Account');

      // Subprocess smoke test
      const sub = await exec('node', [path.resolve(import.meta.dirname, '../src/cli/index.ts'), 'validate', '--source', 'demo', '--fail-on', 'error']);
      assert.equal(JSON.parse(sub.stdout).valid, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
