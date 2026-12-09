// Tests for Field-Level Security (FLS) across live, demo, offline SFDX/MDAPI, snapshots,
// validation (SF014/SF015), diff, data dictionary, SQL export, and CLI.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { runCli } from '../src/cli/index.ts';
import { diffModels, formatDiffMarkdown } from '../src/core/diff.ts';
import { generateDataDictionary } from '../src/core/dictionary.ts';
import { exportSchema } from '../src/core/export.ts';
import { flsReport, getFieldSecurity } from '../src/core/fls.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { loadLive } from '../src/core/ingest/live.ts';
import { loadMetadata, modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import { ModelIndex } from '../src/core/query.ts';
import { loadSnapshot, saveSnapshot } from '../src/core/store.ts';
import { validateModel } from '../src/core/validate.ts';

describe('Field-Level Security (FLS)', () => {
  it('loadDemo resolves Profiles, PermissionSets, PermissionSetGroups, non-permissionable fields, and compound inheritance', async () => {
    const model = await loadDemo();
    const index = new ModelIndex(model);

    const acc = getFieldSecurity(index, { object: 'Account' });
    assert.equal(acc.object, 'Account');

    const idField = acc.fields.find((f) => f.apiName === 'Id')!;
    assert.equal(idField.fls.status, 'notPermissionable');
    assert.equal(idField.fls.permissionable, false);

    const industry = acc.fields.find((f) => f.apiName === 'Industry')!;
    assert.equal(industry.fls.status, 'declared');
    assert.ok(industry.fls.grants.some((g) => g.kind === 'profile' && g.principal === 'System Administrator' && g.edit));
    assert.ok(industry.fls.grants.some((g) => g.kind === 'permissionSetGroup' && g.principal === 'Sales_Ops_Group' && g.edit));

    const billingStreet = acc.fields.find((f) => f.apiName === 'BillingStreet')!;
    assert.equal(billingStreet.compoundFieldName, 'BillingAddress');
    assert.equal(billingStreet.fls.status, 'declared');
    assert.equal(billingStreet.fls.inheritedFrom, 'BillingAddress');
    assert.ok(billingStreet.fls.grants.some((g) => g.principal === 'System Administrator' && g.read && g.edit));

    // PermissionSet filtering
    const projOnly = getFieldSecurity(index, {
      object: 'Project__c',
      principal: 'Project_Manager',
      principalKind: 'permissionSet',
      access: 'edit',
    });
    assert.ok(projOnly.fields.some((f) => f.apiName === 'Budget__c'));
    assert.equal(projOnly.fields.some((f) => f.apiName === 'Name'), false);

    // Hidden field (Invoice__c.Total__c is only granted to Admin, not Standard/ReadOnly)
    const stdInv = getFieldSecurity(index, {
      object: 'Invoice__c',
      principal: 'Standard User',
      access: 'none',
    });
    assert.ok(stdInv.fields.some((f) => f.apiName === 'Total__c'));

    // Org-wide FLS report
    const report = flsReport(index);
    assert.ok(report.objectsConsidered > 0);
    assert.ok(report.declaredFlsFields > 0);
    assert.ok(report.notPermissionableFields > 0);
    assert.ok(report.principals.some((p) => p.principal === 'System Administrator' && p.kind === 'profile'));
    assert.ok(report.principals.some((p) => p.principal === 'Project_Manager' && p.kind === 'permissionSet'));
    assert.ok(report.principals.some((p) => p.principal === 'Sales_Ops_Group' && p.kind === 'permissionSetGroup'));
  });

  it('loadLive supports includeFls: false, retries Parent.Type 400 fallback, and handles non-401 FLS query errors gracefully', async () => {
    const skipped = await loadDemo({ includeFls: false });
    const acc = skipped.objects.find((o) => o.apiName === 'Account')!;
    assert.equal(acc.fields.find((f) => f.apiName === 'Id')!.fls?.status, 'notPermissionable');
    assert.equal(acc.fields.find((f) => f.apiName === 'Industry')!.fls?.status, 'unknown');

    // Simulate older API version rejecting Parent.Type
    let flsCalls = 0;
    const oldApiFetch: FetchLike = async (url, init) => {
      const q = new URL(url).searchParams.get('q') ?? '';
      if (q.includes('FROM FieldPermissions')) {
        flsCalls++;
        if (q.includes('Parent.Type')) {
          return {
            status: 400,
            ok: false,
            text: async () => JSON.stringify([{ errorCode: 'INVALID_FIELD', message: 'No such column Parent.Type' }]),
          };
        }
      }
      return demoFetch(url, init);
    };
    const fallbackModel = await loadLive({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 't',
      objects: ['Account'],
      fetch: oldApiFetch,
      retryDelayMs: 0,
    });
    assert.equal(flsCalls, 2);
    const ind = fallbackModel.objects.find((o) => o.apiName === 'Account')!.fields.find((f) => f.apiName === 'Industry')!;
    assert.equal(ind.fls?.status, 'declared');
    assert.ok(ind.fls!.grants.length > 0);

    // Non-401 error marks FLS Unknown with a warning rather than failing loadLive
    const noPermFetch: FetchLike = async (url, init) => {
      const q = new URL(url).searchParams.get('q') ?? '';
      if (q.includes('FROM FieldPermissions')) {
        return {
          status: 403,
          ok: false,
          text: async () => JSON.stringify([{ errorCode: 'INSUFFICIENT_ACCESS', message: 'Denied' }]),
        };
      }
      return demoFetch(url, init);
    };
    const degraded = await loadLive({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 't',
      objects: ['Account'],
      fetch: noPermFetch,
      retryDelayMs: 0,
    });
    assert.ok(degraded.warnings.some((w) => w.includes('FieldPermissions')));
    assert.equal(
      degraded.objects.find((o) => o.apiName === 'Account')!.fields.find((f) => f.apiName === 'Industry')!.fls?.status,
      'unknown',
    );
  });

  it('metadata ingestion parses Profile & PermissionSet XMLs, securityClassification, complianceGroup, and zip parity', async () => {
    const files = [
      {
        path: 'objects/Widget__c/Widget__c.object-meta.xml',
        text: '<CustomObject><label>Widget</label><sharingModel>Private</sharingModel></CustomObject>',
      },
      {
        path: 'objects/Widget__c/fields/Secret__c.field-meta.xml',
        text: '<CustomField><fullName>Secret__c</fullName><label>Secret</label><type>Text</type><length>40</length><securityClassification>Confidential</securityClassification><complianceGroup>GDPR;PII</complianceGroup></CustomField>',
      },
      {
        path: 'objects/Widget__c/fields/Hidden__c.field-meta.xml',
        text: '<CustomField><fullName>Hidden__c</fullName><label>Hidden</label><type>Text</type><length>40</length></CustomField>',
      },
      {
        path: 'objects/Widget__c/fields/Weird__c.field-meta.xml',
        text: '<CustomField><fullName>Weird__c</fullName><label>Weird</label><type>Text</type><length>40</length></CustomField>',
      },
      {
        path: 'profiles/Sales%20Rep.profile-meta.xml',
        text: `<Profile>
          <fieldPermissions><field>Widget__c.Secret__c</field><readable>true</readable><editable>false</editable></fieldPermissions>
          <fieldPermissions><field>Widget__c.Hidden__c</field><readable>false</readable><editable>false</editable></fieldPermissions>
          <fieldPermissions><field>Widget__c.Weird__c</field><readable>false</readable><editable>true</editable></fieldPermissions>
        </Profile>`,
      },
      {
        path: 'permissionsets/Widget_Editor.permissionset-meta.xml',
        text: `<PermissionSet>
          <label>Widget Editor</label>
          <fieldPermissions><field>Widget__c.Secret__c</field><readable>true</readable><editable>true</editable></fieldPermissions>
        </PermissionSet>`,
      },
    ];

    const model = modelFromMetadataFiles(files, { label: 'SFDXWithFls', location: null });
    const index = new ModelIndex(model);
    const widget = index.object('Widget__c');
    const secret = widget.fields.find((f) => f.apiName === 'Secret__c')!;
    assert.equal(secret.securityClassification, 'Confidential');
    assert.deepEqual(secret.complianceGroup, ['GDPR', 'PII']);
    assert.equal(secret.fls?.status, 'declared');
    assert.deepEqual(
      secret.fls?.grants.map((g) => [g.kind, g.principal, g.read, g.edit]),
      [
        ['permissionSet', 'Widget_Editor', true, true],
        ['profile', 'Sales Rep', true, false],
      ],
    );

    const hidden = widget.fields.find((f) => f.apiName === 'Hidden__c')!;
    assert.equal(hidden.fls?.status, 'declared');
    assert.equal(hidden.fls?.grants.length, 0);

    // Rules SF014 (edit without read) and SF015 (custom field with 0 FLS grants)
    const val = validateModel(index);
    assert.ok(val.issues.some((i) => i.rule === 'SF014' && i.field === 'Weird__c'));
    assert.ok(val.issues.some((i) => i.rule === 'SF015' && i.field === 'Hidden__c'));

    // Missing profile/permset XMLs => unknown status
    const noFlsModel = modelFromMetadataFiles(files.slice(0, 2), { label: 'NoFls', location: null });
    assert.equal(
      noFlsModel.objects.find((o) => o.apiName === 'Widget__c')!.fields.find((f) => f.apiName === 'Secret__c')!.fls?.status,
      'unknown',
    );

    // Zip parity test
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-fls-zip-'));
    try {
      const zipPath = path.join(dir, 'fls.zip');
      const entries: Record<string, Uint8Array> = {};
      for (const f of files) entries[f.path] = strToU8(f.text);
      await writeFile(zipPath, zipSync(entries));
      const zipModel = await loadMetadata(zipPath);
      assert.deepEqual(zipModel.objects[0]!.fields, model.objects[0]!.fields);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('integrates FLS into diff, XSS-safe data dictionary, PostgreSQL comments, snapshots, and CLI', async () => {
    const base = await loadDemo();
    const target = await loadDemo();
    // Escalate Standard User on Invoice__c.Total__c from none -> edit
    const invTotal = target.objects.find((o) => o.apiName === 'Invoice__c')!.fields.find((f) => f.apiName === 'Total__c')!;
    invTotal.fls!.grants.push({
      principal: 'Standard User',
      kind: 'profile',
      read: true,
      edit: true,
      ref: 'test',
    });

    const diff = diffModels(new ModelIndex(base), new ModelIndex(target), { objects: ['Invoice__c'] });
    assert.equal(diff.summary.flsChanges, 1);
    assert.equal(diff.summary.escalatedFls, 1);
    assert.ok(diff.risks.some((r) => r.kind === 'security' && r.severity === 'high' && r.field === 'Total__c'));
    assert.match(formatDiffMarkdown(diff), /FLS `Total__c` \(profile "Standard User"\): `none` -> `edit` \*\*\(escalated\)\*\*/);

    // Dictionary XSS escape + SQL comment check
    const evilModel = modelFromMetadataFiles(
      [
        {
          path: 'objects/Account/Account.object-meta.xml',
          text: '<CustomObject><label>Account</label><sharingModel>Read</sharingModel></CustomObject>',
        },
        {
          path: 'objects/Account/fields/Tag__c.field-meta.xml',
          text: '<CustomField><fullName>Tag__c</fullName><label>Tag</label><type>Text</type><length>40</length><securityClassification>Restricted</securityClassification></CustomField>',
        },
        {
          path: 'profiles/%3Cscript%3Ealert(1)%3C%2Fscript%3E.profile-meta.xml',
          text: '<Profile><fieldPermissions><field>Account.Tag__c</field><readable>true</readable><editable>true</editable></fieldPermissions></Profile>',
        },
      ],
      { label: 'EvilFls', location: null },
    );
    const evilIdx = new ModelIndex(evilModel);
    const html = generateDataDictionary(evilIdx, { format: 'html', includeFlsDetails: true });
    assert.equal(html.includes('<script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('1R / 1E'));

    const sql = exportSchema(evilIdx, { format: 'sql' });
    assert.match(sql, /FLS: 1R\/1E/);
    assert.match(sql, /Classification: Restricted/);

    // Snapshot persistence + CLI `fls`
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-fls-snap-'));
    try {
      const snap = path.join(dir, 'demo.model.json');
      await saveSnapshot(target, snap);
      const reloaded = await loadSnapshot(snap);
      const reloadedTotal = reloaded.objects.find((o) => o.apiName === 'Invoice__c')!.fields.find((f) => f.apiName === 'Total__c')!;
      assert.ok(reloadedTotal.fls?.grants.some((g) => g.principal === 'Standard User' && g.edit));

      let outObj = '';
      assert.equal(
        await runCli(['fls', '--source', 'demo', '--object', 'Account', '--principal', 'System Administrator'], {
          stdout: (s) => (outObj += s),
        }),
        0,
      );
      assert.equal(JSON.parse(outObj).object, 'Account');

      let outReport = '';
      assert.equal(
        await runCli(['fls', '--source', 'demo', '--report'], {
          stdout: (s) => (outReport += s),
        }),
        0,
      );
      assert.ok(JSON.parse(outReport).declaredFlsFields > 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
