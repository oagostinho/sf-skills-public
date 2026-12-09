// Tests for Salesforce Workbench-inspired read-only tools: rich describe metadata,
// key-prefix/Record ID resolution, FLS-aware SOQL builder, query/explain, SOSL,
// org limits inspection, constrained REST GET explorer, and CLI commands.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli/index.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import { ModelIndex, lookupKeyPrefix } from '../src/core/query.ts';
import { buildSoql } from '../src/core/soql.ts';
import { executeSoql, executeSosl, inspectOrg, restGet, validateRestGetPath } from '../src/core/workbench.ts';

describe('Workbench metadata enrichment, key-prefix lookup & SOQL builder', () => {
  it('captures picklistValues, recordTypes, and capabilities from live/demo and SFDX metadata', async () => {
    const demo = await loadDemo();
    const index = new ModelIndex(demo);
    const acc = index.object('Account');
    assert.equal(acc.capabilities?.queryable, true);
    assert.equal(acc.recordTypes?.[0]?.developerName, 'Master');
    const industry = acc.fields.find((f) => f.apiName === 'Industry')!;
    assert.deepEqual(
      industry.picklistValues?.map((p) => p.value),
      ['Agriculture', 'Finance', 'Technology'],
    );

    const sfdx = modelFromMetadataFiles(
      [
        {
          path: 'objects/Project__c/fields/Status__c.field-meta.xml',
          text: `<CustomField>
            <fullName>Status__c</fullName><label>Status</label><type>Picklist</type>
            <valueSet><valueSetDefinition>
              <value><fullName>Planned</fullName><label>Planned</label><default>true</default></value>
              <value><fullName>Archived</fullName><label>Archived</label><isActive>false</isActive><default>false</default></value>
            </valueSetDefinition></valueSet>
          </CustomField>`,
        },
      ],
      { label: 'PicklistTest', location: null },
    );
    const status = sfdx.objects.find((o) => o.apiName === 'Project__c')!.fields.find((f) => f.apiName === 'Status__c')!;
    assert.deepEqual(status.picklistValues, [
      { value: 'Planned', label: 'Planned', active: true, defaultValue: true },
      { value: 'Archived', label: 'Archived', active: false, defaultValue: false },
    ]);
  });

  it('lookupKeyPrefix resolves 3-char prefixes, 15/18-char Record IDs, and rejects invalid IDs', async () => {
    const index = new ModelIndex(await loadDemo());

    const byPrefix = lookupKeyPrefix(index, '001');
    assert.equal(byPrefix.isRecordId, false);
    assert.equal(byPrefix.matches[0]?.apiName, 'Account');

    const byId18 = lookupKeyPrefix(index, 'a01000000000001AAA');
    assert.equal(byId18.isRecordId, true);
    assert.equal(byId18.prefix, 'a01');
    assert.equal(byId18.matches[0]?.apiName, 'Project__c');

    assert.throws(() => lookupKeyPrefix(index, '01'), /Invalid key prefix/);
    assert.throws(() => lookupKeyPrefix(index, '00!'), /Invalid key prefix/);
    assert.throws(() => lookupKeyPrefix(index, '001123'), /Invalid key prefix/);
  });

  it('buildSoql generates parent traversals, child subqueries, and FLS-filtered queries', async () => {
    const index = new ModelIndex(await loadDemo());

    const built = buildSoql(index, {
      object: 'Project__c',
      fields: ['Id', 'Name', 'Budget__c'],
      includeParents: ['Account__c'],
      includeChildren: ['Milestone__c'],
      where: "Status__c = 'Active'",
      orderBy: 'Name ASC',
      limit: 25,
    });
    assert.match(built.soql, /^SELECT Id, Name, Budget__c, Account__r\.Id, Account__r\.Name, \(SELECT Id, Name FROM Milestones__r\) FROM Project__c WHERE Status__c = 'Active' ORDER BY Name ASC LIMIT 25$/);

    // FLS filtering: Invoice__c.Total__c is hidden from Read Only profile
    const flsFiltered = buildSoql(index, {
      object: 'Invoice__c',
      fields: ['Id', 'Name', 'Total__c'],
      forPrincipal: 'Read Only',
    });
    assert.deepEqual(flsFiltered.selectedFields, ['Id', 'Name']);
    assert.deepEqual(flsFiltered.excludedByFls, ['Total__c']);

    assert.throws(() => buildSoql(index, { object: 'Account', fields: ['NoSuchField__c'] }), /no field named/);
    assert.throws(() => buildSoql(index, { object: 'Account', where: 'Id != null; DROP TABLE' }), /semicolons/);
  });
});

describe('Workbench read-only live API utilities (SOQL, SOSL, Org Inspect, REST GET)', () => {
  it('executeSoql enforces read-only SELECT, paginates up to maxRows, and analyzes explain selectivity', async () => {
    const methods: string[] = [];
    const customFetch: FetchLike = async (url, init) => {
      methods.push(init?.method ?? 'GET');
      const u = new URL(url);
      if (u.searchParams.has('explain')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              cardinalityAndCostComputed: true,
              sourceQuery: u.searchParams.get('explain'),
              plans: [
                {
                  leadingOperationType: 'TableScan',
                  fields: [],
                  cardinality: 50000,
                  sobjectCardinality: 50000,
                  relativeCost: 2.5,
                  sobjectType: 'Account',
                },
              ],
            }),
        };
      }
      if (u.pathname.endsWith('/queryAll')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              totalSize: 3,
              done: false,
              nextRecordsUrl: '/services/data/v62.0/query/next-page',
              records: [{ Id: '001a' }, { Id: '001b' }],
            }),
        };
      }
      if (u.pathname.endsWith('/query/next-page')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ totalSize: 3, done: true, records: [{ Id: '001c' }] }),
        };
      }
      return demoFetch(url, init);
    };

    const qRes = await executeSoql({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'secret-token',
      query: 'SELECT Id FROM Account',
      includeDeleted: true,
      maxRows: 3,
      fetch: customFetch,
    });
    assert.equal(qRes.mode, 'queryAll');
    assert.equal(qRes.records.length, 3);
    assert.ok(methods.every((m) => m === 'GET'));

    const explainRes = await executeSoql({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'secret-token',
      query: 'SELECT Id FROM Account',
      explain: true,
      fetch: customFetch,
    });
    assert.equal(explainRes.mode, 'explain');
    assert.equal(explainRes.selective, false);
    assert.ok(explainRes.recommendations.some((r) => r.includes('non-selective')));
    assert.ok(explainRes.recommendations.some((r) => r.includes('TableScan')));

    await assert.rejects(
      () =>
        executeSoql({
          instanceUrl: 'https://demo.my.salesforce.com',
          accessToken: 'secret-token',
          query: 'DELETE FROM Account',
          fetch: demoFetch,
        }),
      /Only read-only SELECT/,
    );
  });

  it('executeSosl groups results by object and rejects non-FIND queries', async () => {
    const res = await executeSosl({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'secret-token',
      search: 'FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)',
      fetch: demoFetch,
    });
    assert.equal(res.totalReturned, 1);
    assert.deepEqual(res.countsByObject, { Account: 1 });

    await assert.rejects(
      () =>
        executeSosl({
          instanceUrl: 'https://demo.my.salesforce.com',
          accessToken: 'secret-token',
          search: 'SELECT Id FROM Account',
          fetch: demoFetch,
        }),
      /FIND/,
    );
  });

  it('inspectOrg computes limit utilization percentages, flags >= 80%, and never leaks tokens', async () => {
    const hotFetch: FetchLike = async (url, init) => {
      if (new URL(url).pathname.endsWith('/limits')) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              DailyApiRequests: { Max: 1000, Remaining: 150 },
              DataStorageMB: { Max: 100, Remaining: 90 },
            }),
        };
      }
      return demoFetch(url, init);
    };

    const info = await inspectOrg({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'super-secret-sf-token',
      fetch: hotFetch,
    });
    assert.equal(info.organization?.name, 'Demo org (invented data)');
    assert.equal(info.highUtilization.length, 1);
    assert.equal(info.highUtilization[0]?.name, 'DailyApiRequests');
    assert.equal(info.highUtilization[0]?.usedPercent, 85);
    assert.equal(JSON.stringify(info).includes('super-secret-sf-token'), false);
  });

  it('restGet enforces /services/data/ GET-only paths and blocks SSRF/traversal', async () => {
    assert.equal(validateRestGetPath('/services/data/v62.0/limits'), '/services/data/v62.0/limits');
    assert.throws(() => validateRestGetPath('https://evil.example.com/services/data/'), /relative/);
    assert.throws(() => validateRestGetPath('/services/oauth2/token'), /must start with/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/../tooling'), /traversal/);

    const res = await restGet({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'tok',
      path: '/services/data/v62.0/limits',
      fetch: demoFetch,
    });
    assert.equal(res.status, 200);
    assert.ok((res.data as any).DailyApiRequests);
  });

  it('CLI supports soql-build and key-prefix commands', async () => {
    let soqlOut = '';
    assert.equal(
      await runCli(
        ['soql-build', '--source', 'demo', '--object', 'Project__c', '--parents', 'Account__c', '--children', 'Milestone__c', '--for-principal', 'Standard User'],
        { stdout: (s) => (soqlOut += s) },
      ),
      0,
    );
    assert.match(JSON.parse(soqlOut).soql, /^SELECT .*Account__r\.Name.*Milestones__r.* FROM Project__c$/);

    let kpOut = '';
    assert.equal(
      await runCli(['key-prefix', '--source', 'demo', '--prefix', '001000000000001AAA'], {
        stdout: (s) => (kpOut += s),
      }),
      0,
    );
    assert.equal(JSON.parse(kpOut).matches[0].apiName, 'Account');
  });
});
