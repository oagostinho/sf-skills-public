// Regression tests for the model cluster of the pre-release audit: metadata ingest, diff, FLS,
// snapshots, the demo org and the Salesforce CLI login. No test reaches a real org.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { diffModels, formatDiffMarkdown } from '../src/core/diff.ts';
import { exportSchema } from '../src/core/export.ts';
import { flsReport, getFieldSecurity } from '../src/core/fls.ts';
import { loadDemo } from '../src/core/ingest/demo.ts';
import type { MetadataFile } from '../src/core/ingest/metadata.ts';
import { loadMetadata, modelFromMetadataFiles, unzipMetadata } from '../src/core/ingest/metadata.ts';
import { ModelIndex } from '../src/core/query.ts';
import { loadSnapshot, saveSnapshot } from '../src/core/store.ts';
import { validateModel } from '../src/core/validate.ts';
import { assertSafeTargetOrg, windowsSfCommandLine } from '../src/sf-auth.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');
const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Splits the concatenated sfdx-xml export into files, as the separator comments name them. */
function filesFromExport(xml: string): MetadataFile[] {
  const files: MetadataFile[] = [];
  for (const chunk of xml.split(/\n(?=<!-- file: )/)) {
    const m = /^<!-- file: (.+?) -->\n([\s\S]*)$/.exec(chunk.trim());
    if (m) files.push({ path: m[1]!, text: m[2]!.trim() });
  }
  return files;
}

describe('metadata ingest', () => {
  it('reads <nameField> as the Name field of a custom object', async () => {
    const model = await loadMetadata(EXAMPLE);
    const invoice = model.objects.find((o) => o.apiName === 'Invoice__c')!;
    const name = invoice.fields.find((f) => f.apiName === 'Name');
    assert.ok(name, 'Invoice__c has a Name field');
    assert.equal(name.label, 'Invoice Number');
    assert.equal(name.type, 'AutoNumber');
    assert.equal(name.custom, false);
    assert.equal(name.fls?.status, 'notPermissionable');

    const text = modelFromMetadataFiles(
      [{ path: 'objects/Foo__c/Foo__c.object-meta.xml', text: `${XML}<CustomObject><label>Foo</label><nameField><label>Foo Name</label><type>Text</type></nameField><sharingModel>Private</sharingModel></CustomObject>` }],
      { label: 't', location: null },
    );
    const fooName = text.objects[0]!.fields.find((f) => f.apiName === 'Name')!;
    assert.deepEqual([fooName.type, fooName.length, fooName.required], ['Text', 80, true]);
  });

  it('names a retrieved standard profile by its Profile.Name and keeps the file name as label', () => {
    const model = modelFromMetadataFiles(
      [
        { path: 'objects/Foo__c/Foo__c.object-meta.xml', text: `${XML}<CustomObject><label>Foo</label></CustomObject>` },
        { path: 'objects/Foo__c/fields/Bar__c.field-meta.xml', text: `${XML}<CustomField><fullName>Bar__c</fullName><type>Text</type></CustomField>` },
        { path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile><fieldPermissions><field>Foo__c.Bar__c</field><readable>true</readable><editable>true</editable></fieldPermissions></Profile>` },
        { path: 'profiles/Sales Rep.profile-meta.xml', text: `${XML}<Profile><fieldPermissions><field>Foo__c.Bar__c</field><readable>true</readable><editable>false</editable></fieldPermissions></Profile>` },
      ],
      { label: 't', location: null },
    );
    const grants = model.objects[0]!.fields.find((f) => f.apiName === 'Bar__c')!.fls!.grants;
    assert.deepEqual(
      grants.map((g) => [g.principal, g.label ?? null]),
      [['Sales Rep', null], ['System Administrator', 'Admin']],
    );
    const index = new ModelIndex(model);
    for (const principal of ['System Administrator', 'Admin']) {
      const r = getFieldSecurity(index, { object: 'Foo__c', principal, access: 'edit' });
      assert.deepEqual(r.fields.map((f) => f.apiName), ['Bar__c'], principal);
    }
  });

  it('stops inflating a zip entry that expands past the size it declares', () => {
    const name = 'objects/Bomb__c/Bomb__c.object-meta.xml';
    const zip = zipSync({ [name]: new Uint8Array(4 * 1024 * 1024) });
    // Rewrite the declared uncompressed size in the local header and the central directory to 100.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(22, 100, true);
    for (let i = zip.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x02014b50) {
        view.setUint32(i + 24, 100, true);
        break;
      }
    }
    assert.throws(() => unzipMetadata(zip), /inflates to more than the 100 bytes it declares/);
  });

  it('still reads an ordinary zip, and refuses a file that is not one', () => {
    const files = unzipMetadata(zipSync({ 'objects/A__c/A__c.object-meta.xml': strToU8(`${XML}<CustomObject><label>A</label></CustomObject>`), 'README.md': strToU8('x') }));
    assert.deepEqual(files.map((f) => f.path), ['objects/A__c/A__c.object-meta.xml']);
    assert.throws(() => unzipMetadata(strToU8('not a zip')), /neither a folder nor a zip/);
  });
});

describe('relationships', () => {
  it('resolves a <referenceTo> spelled in another case to the loaded object, without a stub', () => {
    const model = modelFromMetadataFiles(
      [
        { path: 'objects/Account/Account.object-meta.xml', text: `${XML}<CustomObject><sharingModel>Read</sharingModel></CustomObject>` },
        { path: 'objects/Inv__c/Inv__c.object-meta.xml', text: `${XML}<CustomObject><label>Inv</label></CustomObject>` },
        { path: 'objects/Inv__c/fields/Account__c.field-meta.xml', text: `${XML}<CustomField><fullName>Account__c</fullName><type>Lookup</type><referenceTo>account</referenceTo><relationshipName>Invs</relationshipName></CustomField>` },
      ],
      { label: 't', location: null },
    );
    assert.deepEqual(model.objects.map((o) => o.apiName), ['Account', 'Inv__c']);
    assert.equal(model.relationships[0]!.to, 'Account');
    assert.deepEqual(model.objects[1]!.fields.find((f) => f.apiName === 'Account__c')!.referenceTo, ['Account']);
    assert.ok(!model.warnings.some((w) => w.includes('stubs')));
  });
});

describe('diff against offline metadata', () => {
  it('does not report Id, Name, OwnerId and their relationships as removed after an sfdx-xml round trip', async () => {
    const demo = new ModelIndex(await loadDemo());
    const files = filesFromExport(exportSchema(demo, { format: 'sfdx-xml', kinds: ['custom'] }));
    assert.ok(files.length > 0);
    const project = new ModelIndex(modelFromMetadataFiles(files, { label: 'rt', location: null }));
    const diff = diffModels(demo, project, { kinds: ['custom'] });
    assert.equal(diff.summary.fieldsRemoved, 0);
    assert.equal(diff.summary.relationshipsRemoved, 0);
    assert.equal(diff.summary.highRisks, 0);
    const invoice = diff.fieldsNotCompared.find((n) => n.apiName === 'Invoice__c');
    // Name round-trips through <nameField>, so it is compared.
    assert.deepEqual(invoice?.fields, ['Id', 'OwnerId']);
    assert.match(formatDiffMarkdown(diff), /## Fields Not Compared/);

    // The other direction: fields only the live side lists are not "added" either.
    const reverse = diffModels(project, demo, { kinds: ['custom'] });
    assert.equal(reverse.summary.fieldsAdded, 0);
    assert.equal(reverse.risks.length, 0);
  });

  it('still reports a custom field that the metadata side lacks', async () => {
    const demo = new ModelIndex(await loadDemo());
    const files = filesFromExport(exportSchema(demo, { format: 'sfdx-xml', objects: ['Project__c'] })).filter(
      (f) => !f.path.endsWith('Budget__c.field-meta.xml'),
    );
    const project = new ModelIndex(modelFromMetadataFiles(files, { label: 'rt', location: null }));
    const diff = diffModels(demo, project, { objects: ['Project__c'] });
    assert.deepEqual(diff.objectsModified[0]?.fieldsRemoved, ['Budget__c']);
  });

  it('does not report a standard object label or standard field that metadata XML leaves out', async () => {
    const live = new ModelIndex(await loadDemo());
    const project = new ModelIndex(
      modelFromMetadataFiles([{ path: 'objects/Account/Account.object-meta.xml', text: `${XML}<CustomObject><sharingModel>Read</sharingModel></CustomObject>` }], { label: 'p', location: null }),
    );
    const diff = diffModels(live, project, { objects: ['Account'], includeSharing: false });
    assert.deepEqual(diff.objectsModified[0]?.metadataChanges, []);
    // Region__c is a custom field, which metadata would state: it is still reported.
    assert.deepEqual(diff.objectsModified[0]?.fieldsRemoved, ['Region__c']);
    assert.ok(diff.fieldsNotCompared.find((n) => n.apiName === 'Account')?.fields.includes('Industry'));
  });

  it('compares FLS of a retrieved Admin profile with the live System Administrator profile', async () => {
    const live = await loadDemo();
    const budget = live.objects.find((o) => o.apiName === 'Project__c')!.fields.find((f) => f.apiName === 'Budget__c')!;
    assert.ok(budget.fls?.grants.some((g) => g.principal === 'System Administrator' && g.edit));
    const files = filesFromExport(exportSchema(new ModelIndex(live), { format: 'sfdx-xml', objects: ['Project__c'] }));
    files.push({
      path: 'profiles/Admin.profile-meta.xml',
      text: `${XML}<Profile><fieldPermissions><field>Project__c.Budget__c</field><readable>true</readable><editable>true</editable></fieldPermissions></Profile>`,
    });
    const project = new ModelIndex(modelFromMetadataFiles(files, { label: 'rt', location: null }));
    const diff = diffModels(new ModelIndex(live), project, { objects: ['Project__c'] });
    const changes = diff.objectsModified.flatMap((m) => m.flsChanges);
    assert.ok(!changes.some((c) => c.field === 'Budget__c'), JSON.stringify(changes));
    // Principals the project has no file for are not reported as revoked.
    assert.ok(changes.every((c) => c.principal === 'System Administrator'), JSON.stringify(changes));
    assert.equal(diff.summary.escalatedFls, 0);
  });
});

describe('fls', () => {
  it('lists no field for --access none when the principal matches nothing', async () => {
    const index = new ModelIndex(await loadDemo());
    const r = getFieldSecurity(index, { object: 'Account', principal: 'Sytem Admin typo', access: 'none' });
    assert.equal(r.returnedFields, 0);
    assert.equal(r.warnings?.length, 1);
  });

  it('says that the report is scoped when a principal kind filter is active', async () => {
    const index = new ModelIndex(await loadDemo());
    const scoped = flsReport(index, { principalKind: 'permissionSetGroup' });
    assert.match(scoped.notes?.[0] ?? '', /no grant from the selected principals/);
    assert.equal(flsReport(index).notes, undefined);
  });
});

describe('snapshots', () => {
  it('keep their original source type and location after a reload and a save', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-snap-'));
    try {
      const first = path.join(dir, 'demo.json');
      await saveSnapshot(await loadDemo(), first);
      const reloaded = await loadSnapshot(first);
      assert.equal(reloaded.source.type, 'demo');
      assert.equal(reloaded.source.location, 'https://demo.my.salesforce.com');
      assert.equal(reloaded.source.loadedFrom, first);

      const second = path.join(dir, 'again.json');
      await saveSnapshot(reloaded, second);
      const raw = JSON.parse(await readFile(second, 'utf8'));
      assert.equal(raw.source.type, 'demo');
      assert.equal(raw.source.loadedFrom, undefined);
      assert.ok(!(await readFile(second, 'utf8')).includes(dir));

      // A type this tool does not write is replaced by the origin the content shows.
      raw.source.type = 'live <b>';
      await writeFile(second, JSON.stringify(raw));
      assert.equal((await loadSnapshot(second)).source.type, 'demo');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('demo org', () => {
  it('names the related list of a custom field on a standard object with __r', async () => {
    const model = await loadDemo();
    const mentor = model.relationships.find((r) => r.from === 'User' && r.field === 'Mentor__c');
    assert.equal(mentor?.childRelationshipName, 'Users__r');
    const region = model.relationships.find((r) => r.from === 'Account' && r.field === 'Region__c');
    assert.equal(region?.childRelationshipName, 'Accounts__r');
    assert.ok(!validateModel(new ModelIndex(model)).issues.some((i) => i.rule === 'SF009'));
  });

  it('warns with the real CLI flag and claims no API calls', async () => {
    const model = await loadDemo();
    assert.ok(model.warnings.some((w) => w.includes('Load with --include-system')));
    assert.ok(!model.warnings.some((w) => /includeSystem|API call/.test(w)));
  });
});

describe('sf-auth on Windows', () => {
  it('builds a cmd.exe command line only from characters cmd.exe gives no meaning to', () => {
    assert.equal(windowsSfCommandLine(['org', 'display', '--target-org', 'fixture@example.invalid', '--json']), 'sf org display --target-org fixture@example.invalid --json');
    for (const bad of ['a&calc', 'a|b', 'a^b', '%PATH%', 'a>b', 'a"b', 'a(b)']) {
      assert.throws(() => windowsSfCommandLine(['org', 'display', '--target-org', bad]), /SF_INSTANCE_URL/, bad);
      assert.throws(() => assertSafeTargetOrg(bad, 'win32'), /SF_INSTANCE_URL/, bad);
    }
    assert.equal(assertSafeTargetOrg('a&b', 'linux'), 'a&b');
  });
});

describe('diff FLS against offline principals (review)', () => {
  it('still reports an escalation for a permission set whose project file grants no field access', async () => {
    const live = await loadDemo();
    const files = filesFromExport(exportSchema(new ModelIndex(live), { format: 'sfdx-xml', objects: ['Project__c'] }));
    // The file exists but has no <fieldPermissions>: the project grants Project_Manager nothing.
    files.push({ path: 'permissionsets/Project_Manager.permissionset-meta.xml', text: `${XML}<PermissionSet><label>PM</label></PermissionSet>` });
    const project = modelFromMetadataFiles(files, { label: 'rt', location: null });
    assert.deepEqual(project.flsPrincipals, [{ kind: 'permissionSet', principal: 'Project_Manager', label: 'PM' }]);
    const diff = diffModels(new ModelIndex(project), new ModelIndex(live), { objects: ['Project__c'] });
    const changes = diff.objectsModified.flatMap((m) => m.flsChanges);
    assert.ok(changes.some((c) => c.field === 'Budget__c' && c.principal === 'Project_Manager' && c.escalated), JSON.stringify(changes));
    // Profiles the project has no file for are still left out.
    assert.ok(changes.every((c) => c.principal === 'Project_Manager'), JSON.stringify(changes));
  });

  it('refuses a snapshot whose flsPrincipals is malformed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-snap-'));
    try {
      const file = path.join(dir, 'p.json');
      const model = modelFromMetadataFiles(
        [
          { path: 'objects/Foo__c/Foo__c.object-meta.xml', text: `${XML}<CustomObject><label>Foo</label></CustomObject>` },
          { path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile></Profile>` },
        ],
        { label: 't', location: null },
      );
      await saveSnapshot(model, file);
      assert.deepEqual((await loadSnapshot(file)).flsPrincipals, [{ kind: 'profile', principal: 'System Administrator', label: 'Admin' }]);
      const raw = JSON.parse(await readFile(file, 'utf8'));
      raw.flsPrincipals = [{ kind: 'role', principal: 'x' }];
      await writeFile(file, JSON.stringify(raw));
      await assert.rejects(loadSnapshot(file), /flsPrincipals/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
