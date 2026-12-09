// Regression tests for the final integrated review, model cluster: FLS in a project-to-project diff,
// zips with data descriptors, snapshots written by the code before the release fixes, and
// --principal on a principal file that grants nothing. No test reaches a real org.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { deflateSync, strToU8 } from 'fflate';
import { diffModels } from '../src/core/diff.ts';
import { flsReport, getFieldSecurity } from '../src/core/fls.ts';
import { loadDemo } from '../src/core/ingest/demo.ts';
import type { MetadataFile } from '../src/core/ingest/metadata.ts';
import { modelFromMetadataFiles, unzipMetadata } from '../src/core/ingest/metadata.ts';
import type { OrgModel } from '../src/core/model.ts';
import { ModelIndex } from '../src/core/query.ts';
import { buildSoql } from '../src/core/soql.ts';
import { loadSnapshot } from '../src/core/store.ts';

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';

const OBJECT_FILES: MetadataFile[] = [
  {
    path: 'objects/Project__c/Project__c.object-meta.xml',
    text: `${XML}<CustomObject><label>Project</label><nameField><label>Project Name</label><type>Text</type></nameField><sharingModel>Private</sharingModel></CustomObject>`,
  },
  {
    path: 'objects/Project__c/fields/Budget__c.field-meta.xml',
    text: `${XML}<CustomField><fullName>Budget__c</fullName><label>Budget</label><type>Currency</type><precision>18</precision><scale>2</scale></CustomField>`,
  },
  { path: 'objects/Account/Account.object-meta.xml', text: `${XML}<CustomObject><sharingModel>Read</sharingModel></CustomObject>` },
  {
    path: 'objects/Account/fields/Tier__c.field-meta.xml',
    text: `${XML}<CustomField><fullName>Tier__c</fullName><label>Tier</label><type>Text</type><length>20</length></CustomField>`,
  },
];

const fieldPermission = (field: string, editable: boolean) =>
  `<fieldPermissions><field>${field}</field><readable>true</readable><editable>${editable}</editable></fieldPermissions>`;

const project = (extra: MetadataFile[]): OrgModel => modelFromMetadataFiles([...OBJECT_FILES, ...extra], { label: 'p', location: null });

const flsChanges = (base: OrgModel, target: OrgModel) =>
  diffModels(new ModelIndex(base), new ModelIndex(target)).objectsModified.flatMap((m) => m.flsChanges.map((c) => ({ object: m.apiName, ...c })));

describe('diff FLS between two offline projects (F1)', () => {
  const admin: MetadataFile = { path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile>${fieldPermission('Project__c.Budget__c', false)}</Profile>` };
  const superUser: MetadataFile = {
    path: 'permissionsets/Super_User.permissionset-meta.xml',
    text: `${XML}<PermissionSet><label>Super User</label>${fieldPermission('Project__c.Budget__c', true)}</PermissionSet>`,
  };

  it('reports a permission set the branch adds as a HIGH escalation', () => {
    const main = project([admin]);
    const branch = project([admin, superUser]);
    const diff = diffModels(new ModelIndex(main), new ModelIndex(branch));
    const changes = diff.objectsModified.flatMap((m) => m.flsChanges);
    assert.deepEqual(changes, [{ field: 'Budget__c', principal: 'Super_User', kind: 'permissionSet', from: 'none', to: 'edit', escalated: true }]);
    assert.ok(diff.risks.some((r) => r.severity === 'high' && r.kind === 'security' && r.field === 'Budget__c' && r.message.includes('Super_User')), JSON.stringify(diff.risks));
    assert.equal(diff.summary.escalatedFls, 1);
  });

  it('reports a permission set the branch deletes as a revoked grant', () => {
    const changes = flsChanges(project([admin, superUser]), project([admin]));
    assert.deepEqual(changes, [{ object: 'Project__c', field: 'Budget__c', principal: 'Super_User', kind: 'permissionSet', from: 'edit', to: 'none', escalated: false }]);
  });

  it('still leaves out principals the project has no file for when the other side is describe-based', async () => {
    const live = await loadDemo();
    const changes = flsChanges(project([superUser]), live).filter((c) => c.object === 'Project__c');
    assert.ok(changes.length > 0);
    assert.ok(changes.every((c) => c.principal === 'Super_User'), JSON.stringify(changes));
  });
});

// A zip as a streaming writer (Java's ZipOutputStream, Python writing to a pipe) produces it: general
// purpose bit 3 set, sizes and CRC zero in the local header and given in a data descriptor after the
// data. The central directory has the real values.
function zipWithDataDescriptors(entries: Array<{ name: string; data: Uint8Array }>, opts: { descriptor?: boolean } = {}): Uint8Array {
  const descriptor = opts.descriptor ?? true;
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const push = (b: Uint8Array) => {
    parts.push(b);
    offset += b.length;
  };
  for (const e of entries) {
    const name = strToU8(e.name);
    const compressed = deflateSync(e.data, { level: 0 });
    const crc = crc32(e.data);
    const flags = descriptor ? 0x0008 : 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, flags, true);
    local.setUint16(8, 8, true);
    local.setUint16(12, 0x21, true);
    if (!descriptor) {
      local.setUint32(14, crc, true);
      local.setUint32(18, compressed.length, true);
      local.setUint32(22, e.data.length, true);
    }
    local.setUint16(26, name.length, true);
    const localOffset = offset;
    push(new Uint8Array(local.buffer));
    push(name);
    push(compressed);
    if (descriptor) {
      const dd = new DataView(new ArrayBuffer(16));
      dd.setUint32(0, 0x08074b50, true);
      dd.setUint32(4, crc, true);
      dd.setUint32(8, compressed.length, true);
      dd.setUint32(12, e.data.length, true);
      push(new Uint8Array(dd.buffer));
    }
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, flags, true);
    cd.setUint16(10, 8, true);
    cd.setUint16(14, 0x21, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, compressed.length, true);
    cd.setUint32(24, e.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, localOffset, true);
    central.push(new Uint8Array(cd.buffer), name);
  }
  const cdStart = offset;
  for (const c of central) push(c);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, offset - cdStart, true);
  eocd.setUint32(16, cdStart, true);
  push(new Uint8Array(eocd.buffer));
  const out = new Uint8Array(offset);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const hasSignature = (b: Uint8Array): boolean => Buffer.from(b).includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

describe('zip entries found through the central directory (SEC-1)', () => {
  // A stored deflate block copies its input, so this entry's compressed bytes contain PK\x03\x04.
  const first = { name: 'unpackaged/objects/Big__c.object', text: `${XML}<CustomObject><description>PK\u0003\u0004 ${'x'.repeat(40_000)}</description></CustomObject>` };
  const second = { name: 'unpackaged/objects/Other__c.object', text: `${XML}<CustomObject><label>Other</label></CustomObject>` };
  const entries = [first, second].map((e) => ({ name: e.name, data: strToU8(e.text) }));

  it('reads a data-descriptor zip whose compressed bytes contain a local header signature', () => {
    const zip = zipWithDataDescriptors(entries);
    assert.ok(hasSignature(deflateSync(entries[0]!.data, { level: 0 })));
    const files = unzipMetadata(zip);
    assert.deepEqual(
      files.map((f) => [f.path, f.text]),
      [
        ['unpackaged/objects/Big__c.object', first.text],
        ['unpackaged/objects/Other__c.object', second.text],
      ],
    );
  });

  it('reads the same entries with the sizes in the local headers', () => {
    const files = unzipMetadata(zipWithDataDescriptors(entries, { descriptor: false }));
    assert.deepEqual(files.map((f) => f.text), [first.text, second.text]);
  });

  it('counts every central directory entry toward the total cap, also entries that share their bytes', () => {
    const one = strToU8(`${XML}<CustomObject><label>${'y'.repeat(1000)}</label></CustomObject>`);
    const zip = zipWithDataDescriptors([{ name: 'objects/A__c.object', data: one }]);
    // Add a second central directory record that points at the same local header.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocd = zip.length - 22;
    const cdStart = view.getUint32(eocd + 16, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const record = zip.slice(cdStart, cdStart + cdSize);
    const nameAt = 46;
    record.set(strToU8('objects/B__c.object'), nameAt);
    const doubled = new Uint8Array(zip.length + record.length);
    doubled.set(zip.subarray(0, eocd), 0);
    doubled.set(record, eocd);
    doubled.set(zip.subarray(eocd), eocd + record.length);
    const dv = new DataView(doubled.buffer);
    dv.setUint16(eocd + record.length + 8, 2, true);
    dv.setUint16(eocd + record.length + 10, 2, true);
    dv.setUint32(eocd + record.length + 12, cdSize * 2, true);
    assert.equal(unzipMetadata(doubled).length, 2);
    assert.throws(() => unzipMetadata(doubled, 'z', one.length + 10), /expands beyond/);
    // Level 0 adds a 5-byte block header, and an entry counts at least its compressed size.
    assert.equal(unzipMetadata(doubled, 'z', (one.length + 10) * 2).length, 2);
  });

  it('refuses a truncated zip and a file without an end-of-central-directory record', () => {
    const zip = zipWithDataDescriptors(entries);
    assert.throws(() => unzipMetadata(zip.subarray(0, zip.length - 30)), /zip/);
    assert.throws(() => unzipMetadata(strToU8('PK\u0003\u0004 not really a zip')), /neither a folder nor a zip|zip/);
  });

  // Many central directory records sharing one deflate entry that inflates to nothing: the output
  // never grows, so only counting the compressed bytes stops the reader decoding them again and again.
  function sharedEmptyEntries(blocks: number, copies: number, names: (i: number) => string): Uint8Array {
    const data = new Uint8Array(blocks * 5 + 5);
    for (let i = 0; i < blocks; i++) data.set([0x00, 0x00, 0x00, 0xff, 0xff], i * 5); // empty stored block
    data.set([0x01, 0x00, 0x00, 0xff, 0xff], blocks * 5); // final empty stored block
    const first = strToU8(names(0));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, 8, true);
    local.setUint32(18, data.length, true);
    local.setUint16(26, first.length, true);
    const records: Uint8Array[] = [];
    for (let i = 0; i < copies; i++) {
      const name = strToU8(names(i));
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(10, 8, true);
      cd.setUint32(20, data.length, true);
      cd.setUint16(28, name.length, true);
      const rec = new Uint8Array(46 + name.length);
      rec.set(new Uint8Array(cd.buffer));
      rec.set(name, 46);
      records.push(rec);
    }
    const cdStart = 30 + first.length + data.length;
    const cdSize = records.reduce((n, r) => n + r.length, 0);
    const out = new Uint8Array(cdStart + cdSize + 22);
    out.set(new Uint8Array(local.buffer));
    out.set(first, 30);
    out.set(data, 30 + first.length);
    let at = cdStart;
    for (const r of records) {
      out.set(r, at);
      at += r.length;
    }
    const eocd = new DataView(out.buffer, at);
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, copies, true);
    eocd.setUint16(10, copies, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, cdStart, true);
    return out;
  }

  it('counts the compressed bytes of entries that share data inflating to nothing', () => {
    const zip = sharedEmptyEntries(2000, 50, (i) => `objects/A${i}__c.object`);
    const compressedSize = 2000 * 5 + 5;
    assert.equal(unzipMetadata(zip, 'z', compressedSize * 50).length, 50);
    assert.throws(() => unzipMetadata(zip, 'z', compressedSize * 10), /expands beyond/);
  });

  it('keeps the later of two entries with the same name, as other zip readers do', () => {
    const zip = sharedEmptyEntries(1, 3, () => 'objects/A__c.object');
    assert.equal(unzipMetadata(zip).length, 1);
  });
});

// The code before the release fixes named a retrieved standard profile by its file name ("Admin"),
// wrote no flsPrincipals, and saved a reloaded snapshot with source type "snapshot".
function oldSnapshot(tierEditable: boolean, type: string): object {
  const model = project([{ path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile>${fieldPermission('Account.Tier__c', tierEditable)}</Profile>` }]);
  const { flsPrincipals: _dropped, ...rest } = model;
  for (const o of rest.objects) {
    for (const f of o.fields) {
      for (const g of f.fls?.grants ?? []) {
        if (g.kind === 'profile' && g.label) {
          g.principal = g.label;
          delete g.label;
        }
      }
    }
  }
  // That code also had no Name field from <nameField>.
  for (const o of rest.objects) o.fields = o.fields.filter((f) => f.apiName !== 'Name');
  return { ...rest, source: { ...rest.source, type, location: '/tmp/old.json' } };
}

async function withSnapshot<T>(content: object, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-old-'));
  try {
    const file = path.join(dir, 'old.json');
    await writeFile(file, JSON.stringify(content));
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('snapshots written before the release fixes (F2, F3)', () => {
  const current = (tierEditable: boolean) =>
    project([{ path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile>${fieldPermission('Account.Tier__c', tierEditable)}</Profile>` }]);

  it('names an old standard-profile grant as the org does, so a diff reports its escalation', async () => {
    await withSnapshot(oldSnapshot(false, 'sfdx'), async (file) => {
      const old = await loadSnapshot(file);
      const tier = old.objects.find((o) => o.apiName === 'Account')!.fields.find((f) => f.apiName === 'Tier__c')!;
      assert.deepEqual(tier.fls!.grants.map((g) => [g.principal, g.label]), [['System Administrator', 'Admin']]);
      const diff = diffModels(new ModelIndex(old), new ModelIndex(current(true)));
      const changes = diff.objectsModified.flatMap((m) => m.flsChanges);
      assert.deepEqual(changes, [{ field: 'Tier__c', principal: 'System Administrator', kind: 'profile', from: 'read', to: 'edit', escalated: true }]);
      assert.ok(diff.risks.some((r) => r.severity === 'high' && r.field === 'Tier__c'));
    });
  });

  it('treats a re-saved old snapshot (type "snapshot") of a project as offline metadata', async () => {
    await withSnapshot(oldSnapshot(false, 'snapshot'), async (file) => {
      const old = await loadSnapshot(file);
      assert.equal(old.source.type, 'sfdx');
      const unchanged = diffModels(new ModelIndex(old), new ModelIndex(current(false)));
      assert.deepEqual(unchanged.objectsModified, [], JSON.stringify(unchanged.objectsModified));
      assert.deepEqual(unchanged.risks, []);
      const escalated = diffModels(new ModelIndex(old), new ModelIndex(current(true))).objectsModified.flatMap((m) => m.flsChanges);
      assert.deepEqual(escalated.map((c) => [c.principal, c.from, c.to]), [['System Administrator', 'read', 'edit']]);
    });
  });

  it('infers live or demo for a re-saved old snapshot of a describe-based source', async () => {
    const demo = await loadDemo();
    await withSnapshot({ ...demo, source: { ...demo.source, type: 'snapshot' } }, async (file) => {
      assert.equal((await loadSnapshot(file)).source.type, 'demo');
    });
    await withSnapshot({ ...demo, source: { ...demo.source, type: 'snapshot', synthetic: false } }, async (file) => {
      const reloaded = await loadSnapshot(file);
      assert.equal(reloaded.source.type, 'live');
      // A describe-based model keeps its profile names, even one spelled like a profile file name.
      assert.deepEqual(reloaded.objects, demo.objects);
    });
  });
});

describe('fls --principal on a principal file that grants nothing (F4)', () => {
  const model = project([
    { path: 'profiles/Admin.profile-meta.xml', text: `${XML}<Profile>${fieldPermission('Account.Tier__c', true)}</Profile>` },
    { path: 'profiles/ReadOnly.profile-meta.xml', text: `${XML}<Profile></Profile>` },
    { path: 'permissionsets/Auditor.permissionset-meta.xml', text: `${XML}<PermissionSet><label>Audit Team</label></PermissionSet>` },
  ]);
  const index = new ModelIndex(model);

  it('keeps the file name or label of each declared principal', () => {
    assert.deepEqual(model.flsPrincipals, [
      { kind: 'permissionSet', principal: 'Auditor', label: 'Audit Team' },
      { kind: 'profile', principal: 'Read Only', label: 'ReadOnly' },
      { kind: 'profile', principal: 'System Administrator', label: 'Admin' },
    ]);
  });

  it('lists every declared field for --access none, by org name, file name or label', () => {
    for (const principal of ['Read Only', 'ReadOnly', 'Auditor', 'Audit Team']) {
      const r = getFieldSecurity(index, { object: 'Account', principal, access: 'none' });
      assert.equal(r.warnings, undefined, principal);
      assert.deepEqual(r.fields.map((f) => f.apiName), ['Tier__c'], principal);
    }
    const admin = getFieldSecurity(index, { object: 'Account', principal: 'Admin', access: 'none' });
    assert.deepEqual(admin.fields, []);
  });

  it('respects --principal-kind and still warns on a name that matches nothing', () => {
    const wrongKind = getFieldSecurity(index, { object: 'Account', principal: 'Read Only', principalKind: 'permissionSet', access: 'none' });
    assert.ok(wrongKind.warnings?.length);
    assert.deepEqual(wrongKind.fields, []);
    const nobody = getFieldSecurity(index, { object: 'Account', principal: 'Nobody', access: 'none' });
    assert.ok(nobody.warnings?.length);
  });

  it('reports the fields such a principal cannot reach in fls --report', () => {
    const report = flsReport(index, { principal: 'Read Only' });
    assert.equal(report.warnings, undefined);
    assert.ok(report.inaccessibleFields.some((f) => f.object === 'Account' && f.field === 'Tier__c'), JSON.stringify(report.inaccessibleFields));
  });

  it('uses an exact permission set with no grants when building SOQL', () => {
    const index = new ModelIndex(project([
      { path: 'permissionsets/Audit.permissionset-meta.xml', text: '<PermissionSet><label>Audit Team</label></PermissionSet>' },
      {
        path: 'permissionsets/Audit_Editors.permissionset-meta.xml',
        text: `<PermissionSet><label>Audit Team Editors</label>${fieldPermission('Account.Tier__c', true)}</PermissionSet>`,
      },
    ]));
    for (const forPrincipal of ['Audit', 'Audit Team']) {
      const query = buildSoql(index, { object: 'Account', fields: ['Tier__c'], forPrincipal });
      assert.equal(query.soql, 'SELECT Id FROM Account');
      assert.deepEqual(query.excludedByFls, ['Tier__c']);
      assert.deepEqual(query.warnings, []);
    }
  });

  it('accepts a snapshot flsPrincipals entry with a label and refuses a label that is not text', async () => {
    await withSnapshot(model, async (file) => {
      assert.deepEqual((await loadSnapshot(file)).flsPrincipals, model.flsPrincipals);
    });
    await withSnapshot({ ...model, flsPrincipals: [{ kind: 'profile', principal: 'X', label: 5 }] }, async (file) => {
      await assert.rejects(loadSnapshot(file), /flsPrincipals/);
    });
  });
});

describe('fieldsNotCompared reason (F6)', () => {
  it('does not claim that offline metadata never lists Name', async () => {
    const live = await loadDemo();
    const diff = diffModels(new ModelIndex(project([])), new ModelIndex(live), { objects: ['Account'] });
    const reasons = diff.fieldsNotCompared.map((f) => f.reason);
    assert.ok(reasons.length > 0);
    for (const r of reasons) {
      assert.ok(!/never lists Id, Name/.test(r), r);
      assert.match(r, /Name field of a standard object/);
    }
  });
});
