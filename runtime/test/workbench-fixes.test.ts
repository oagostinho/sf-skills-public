// Release fixes for the read-only workbench: the rest-get allowlist, SOQL/SOSL clauses that write,
// semicolons inside string literals, soql-build warnings without FLS data, and rest-get versions.
// All org calls go to a fake fetch; nothing contacts Salesforce.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli/index.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { loadLive, queryPagePath } from '../src/core/ingest/live.ts';
import { modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import { ModelIndex } from '../src/core/query.ts';
import { buildSoql } from '../src/core/soql.ts';
import { executeSoql, executeSosl, restGet, validateRestGetPath } from '../src/core/workbench.ts';

function recordingFetch() {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    const path = new URL(url).pathname;
    const body = path === '/services/data/' ? [{ version: '62.0' }] : { records: [], totalSize: 0, done: true, plans: [] };
    return { status: 200, ok: true, text: async () => JSON.stringify(body) };
  };
  return { urls, fetch };
}

describe('live request destinations', () => {
  it('keeps reflected credentials and unstructured response bodies out of diagnostics', async () => {
    const token = 'fixture-only-value';
    for (const body of [JSON.stringify([{ errorCode: 'INVALID_SESSION_ID', message: `Expired ${token}` }]), `Login page with ${token}`]) {
      const fetch: FetchLike = async () => ({ ok: false, status: 401, text: async () => body });
      const options = { instanceUrl: 'https://demo.my.salesforce.com', accessToken: token, fetch };
      for (const call of [() => loadLive({ ...options, apiVersion: '62.0' }), () => restGet({ ...options, path: '/services/data/' })]) {
        await assert.rejects(call, (err: Error) => {
          assert.match(err.message, /rejected the access token/);
          assert.ok(!err.message.includes(token) && !err.message.includes('Login page'));
          return true;
        });
      }
    }
  });

  it('asks for the current instance on an HTTP redirect', async (t) => {
    const redirected: typeof globalThis.fetch = async (_url, init) => {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: '/login' } });
    };
    const fetch = t.mock.method(globalThis, 'fetch', redirected);
    await assert.rejects(restGet({
      instanceUrl: 'https://demo.my.salesforce.com', accessToken: 'fixture', path: '/services/data/',
    }), /redirected.*instance URL/);
    assert.equal(fetch.mock.callCount(), 1);
  });

  it('follows versioned query locators only', () => {
    for (const resource of ['query', 'queryAll', 'tooling/query']) {
      const page = `/services/data/v62.0/${resource}/example-2000`;
      assert.equal(queryPagePath(page, '62.0'), page);
    }
    assert.throws(() => queryPagePath('/services/data/v62.0/limits', '62.0'), /continuation URL/);
    assert.throws(() => queryPagePath('/services/data/v61.0/query/example-2000', '62.0'), /continuation URL/);
  });
});

const creds = { instanceUrl: 'https://fake.my.salesforce.com', accessToken: 'tok' };

describe('rest-get allowlist', () => {
  it('allows the documented read resources', () => {
    for (const ok of [
      '/services/data/',
      '/services/data/v62.0',
      '/services/data/v62.0/',
      '/services/data/v62.0/limits',
      '/services/data/v62.0/limits/recordCount?sObjects=Account',
      '/services/data/v62.0/sobjects',
      '/services/data/v62.0/sobjects/Account/describe',
      '/services/data/v62.0/sobjects/Account/001000000000001AAA',
      '/services/data/v62.0/query?q=SELECT%20Id%20FROM%20Account',
      '/services/data/v62.0/query/01gD0000002HU6KIAW-2000',
      '/services/data/v62.0/queryAll?q=SELECT+Id+FROM+Account',
      '/services/data/v62.0/query?explain=SELECT%20Id%20FROM%20Account',
      '/services/data/v62.0/search?q=FIND%20%7Bacme%7D',
      '/services/data/v62.0/search/scopeOrder',
      '/services/data/v62.0/parameterizedSearch?q=acme',
      '/services/data/v62.0/recent',
      '/services/data/v62.0/ui-api/object-info/Account',
      '/services/data/v62.0/tooling/sobjects/ApexClass/describe',
      '/services/data/v62.0/tooling/query?q=SELECT%20Id%20FROM%20ApexClass',
      '/services/data/v62.0/tooling/search?q=FIND%20%7Bx%7D',
      '/services/data/V62.0/SObjects/Account/Describe',
    ]) {
      assert.equal(validateRestGetPath(ok), ok, ok);
    }
  });

  it('refuses anonymous Apex, test runs and anything else not on the list, in any case or encoding', () => {
    for (const bad of [
      '/services/data/v62.0/tooling/executeAnonymous/?anonymousBody=delete%20%5BSELECT%20Id%20FROM%20Account%5D%3B',
      '/services/data/v62.0/tooling/executeAnonymous?anonymousBody=x',
      '/services/data/v62.0/Tooling/ExecuteAnonymous?anonymousBody=x',
      '/services/data/v62.0/tooling/%65xecuteAnonymous?anonymousBody=x',
      '/services/data/v62.0/%74ooling/executeanonymous?anonymousBody=x',
      '/services/data/v62.0/tooling/runTestsSynchronous/?classnames=MyTest',
      '/services/data/v62.0/tooling/runTestsAsynchronous?classids=01p',
      '/services/data/v62.0/tooling/RUNTESTSASYNCHRONOUS?classids=01p',
      '/services/data/v62.0/tooling/runTests?classids=01p',
      '/services/data/v62.0/tooling/completions?type=apex',
      '/services/data/v62.0/tooling/%2565xecuteAnonymous?anonymousBody=x',
      '/services/data/v62.0/query/..;/tooling/executeAnonymous?anonymousBody=x',
      '/services/data/v62.0/sobjects;/x',
      '/services/data/v62.0/query',
      '/services/data/v62.0/query/a/b',
      '/services/data/v62.0/actions/standard/emailSimple',
      '/services/data/v62.0/composite',
      '/services/data/v62.0/connect/communities',
      '/services/data/v62.0/process/approvals',
      '/services/data/v62.0//tooling/executeAnonymous',
      '/services/data/latest/limits',
      '/services/data/v62.0/limits#x',
      '/services/data/v62.0/sobjects/..%00/..%00/tooling/executeAnonymous?anonymousBody=x',
      '/services/data/v62.0/sobjects/..%5C..%5Ctooling%5CexecuteAnonymous?anonymousBody=x',
      '/services/data/v62.0/sobjects/x%0a/y',
    ]) {
      assert.throws(() => validateRestGetPath(bad), /allowlist|"#"|";"|traversal|percent/, bad);
    }
  });

  it('still blocks traversal, other hosts and other prefixes', () => {
    assert.throws(() => validateRestGetPath('/services/data/v62.0/../tooling'), /traversal/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/%2e%2e/tooling/executeAnonymous'), /traversal/);
    assert.throws(() => validateRestGetPath('https://evil.example.com/services/data/'), /relative/);
    assert.throws(() => validateRestGetPath('/services/apexrest/x'), /must start with/);
  });

  it('refuses parameters and query clauses that write view or usage statistics', () => {
    for (const bad of [
      '/services/data/v62.0/parameterizedSearch?q=acme&updateTracking=true',
      '/services/data/v62.0/parameterizedSearch?q=acme&UpdateViewStat=true',
      '/services/data/v62.0/ui-api/records/001000000000001AAA?fields=Account.Name&updateMru=true',
      '/services/data/v62.0/ui-api/records/001000000000001AAA?update%4Dru=true',
      '/services/data/v62.0/query?q=SELECT%20Id%20FROM%20Account%20FOR%20VIEW',
      '/services/data/v62.0/queryAll?q=SELECT+Id+FROM+Account+for+reference',
      '/services/data/v62.0/search?q=FIND%20%7Bx%7D%20RETURNING%20KnowledgeArticleVersion(Id)%20UPDATE%20TRACKING',
    ]) {
      assert.throws(() => validateRestGetPath(bad), /writes/, bad);
    }
  });

  it('sends nothing for a refused path, and needs no version-discovery request', async () => {
    const { urls, fetch } = recordingFetch();
    await assert.rejects(
      restGet({ ...creds, fetch, path: '/services/data/v62.0/tooling/executeAnonymous/?anonymousBody=x' }),
      /allowlist/,
    );
    assert.deepEqual(urls, []);

    await restGet({ ...creds, fetch, path: '/services/data/v62.0/limits' });
    assert.deepEqual(urls, ['https://fake.my.salesforce.com/services/data/v62.0/limits']);
  });

  it('refuses an HTTP method override parameter', () => {
    assert.throws(() => validateRestGetPath('/services/data/v62.0/sobjects/Account/001000000000001AAA?_HttpMethod=DELETE'), /_HttpMethod/);
    assert.throws(() => validateRestGetPath('/services/data/v62.0/limits?_httpmethod=POST'), /_HttpMethod/);
  });

  it('CLI rest-get checks the path and --api-version before resolving credentials', async () => {
    let resolved = 0;
    const resolveOrg = async () => {
      resolved++;
      return creds;
    };
    for (const args of [
      ['rest-get', '--target-org', 'my-alias', '--rest-path', '/services/data/v62.0/tooling/executeAnonymous?anonymousBody=x'],
      ['rest-get', '--target-org', 'my-alias', '--rest-path', '/services/data/v62.0/limits', '--api-version', '61.0'],
    ]) {
      const code = await runCli(args, { resolveOrg, stdout: () => {}, stderr: () => {} });
      assert.equal(code, 1, args.join(' '));
    }
    assert.equal(resolved, 0);
  });

  it('CLI rest-get refuses executeAnonymous and --api-version without sending a request', async () => {
    const { urls, fetch } = recordingFetch();
    const env = { SF_INSTANCE_URL: creds.instanceUrl, SF_ACCESS_TOKEN: creds.accessToken };
    let err = '';
    const code = await runCli(
      ['rest-get', '--rest-path', '/services/data/v62.0/Tooling/ExecuteAnonymous?anonymousBody=x'],
      { env, fetch, stdout: () => {}, stderr: (s: string) => (err += s) },
    );
    assert.equal(code, 1);
    assert.match(err, /allowlist/);

    err = '';
    const code2 = await runCli(
      ['rest-get', '--rest-path', '/services/data/v62.0/limits', '--api-version', '61.0'],
      { env, fetch, stdout: () => {}, stderr: (s: string) => (err += s) },
    );
    assert.equal(code2, 1);
    assert.match(err, /api-version/);
    assert.deepEqual(urls, []);
  });
});

describe('soql-run and sosl-run refuse clauses that write', () => {
  it('rejects FOR VIEW, FOR REFERENCE, FOR UPDATE, UPDATE TRACKING and UPDATE VIEWSTAT', async () => {
    const { urls, fetch } = recordingFetch();
    for (const query of [
      'SELECT Id FROM Account LIMIT 1 FOR VIEW',
      'select Id from Account for   reference',
      'SELECT Id FROM Account FOR UPDATE',
      "SELECT Title FROM FAQ__kav WHERE PublishStatus='Online' UPDATE VIEWSTAT",
      "SELECT Title FROM FAQ__kav WHERE PublishStatus='Online'\nUPDATE TRACKING",
    ]) {
      await assert.rejects(executeSoql({ ...creds, fetch, query }), /writes to the org/, query);
      await assert.rejects(executeSoql({ ...creds, fetch, query, explain: true }), /writes to the org/, query);
    }
    for (const search of [
      'FIND {x} RETURNING KnowledgeArticleVersion(Id) UPDATE TRACKING',
      'FIND {x} RETURNING KnowledgeArticleVersion(Id) update viewstat',
      "FIND {a'} UPDATE TRACKING RETURNING Account(Name WHERE Name = 'b')",
    ]) {
      await assert.rejects(executeSosl({ ...creds, fetch, search }), /writes to the org/, search);
    }
    assert.deepEqual(urls, []);
  });

  it('ignores those words and semicolons inside quoted strings and SOSL search terms', async () => {
    const { urls, fetch } = recordingFetch();
    await executeSoql({ ...creds, fetch, query: "SELECT Id FROM Account WHERE Name = 'for view; update tracking'" });
    await executeSosl({ ...creds, fetch, search: 'FIND {for view} RETURNING Account(Name)' });
    assert.equal(urls.filter((u) => !u.endsWith('/services/data/')).length, 2);
    await assert.rejects(executeSoql({ ...creds, fetch, query: "SELECT Id FROM Account WHERE Name = 'x'; SELECT" }), /semicolons/);
    await assert.rejects(executeSoql({ ...creds, fetch, query: "SELECT Id FROM Account WHERE Name = 'x FOR VIEW" }), /writes/);
  });
});

describe('soql-build fixes', () => {
  it('accepts a semicolon inside a quoted WHERE literal but not outside one', async () => {
    const index = new ModelIndex(await loadDemo());
    const built = buildSoql(index, { object: 'Account', fields: ['Id', 'Name'], where: "Name = 'a;b'" });
    assert.equal(built.soql, "SELECT Id, Name FROM Account WHERE Name = 'a;b'");
    assert.throws(() => buildSoql(index, { object: 'Account', where: "Name = 'a'; x" }), /semicolons/);
    assert.throws(() => buildSoql(index, { object: 'Account', where: "Name = 'a\\'; x" }), /semicolons/);
  });

  it('does not claim fields were excluded when the model has no FLS data', () => {
    const model = modelFromMetadataFiles(
      [
        { path: 'objects/Doc__c/Doc__c.object-meta.xml', text: '<CustomObject><label>Doc</label><sharingModel>Private</sharingModel></CustomObject>' },
        { path: 'objects/Doc__c/fields/Title__c.field-meta.xml', text: '<CustomField><fullName>Title__c</fullName><type>Text</type><length>80</length><required>true</required></CustomField>' },
      ],
      { label: 'NoFls', location: null },
    );
    const built = buildSoql(new ModelIndex(model), { object: 'Doc__c', fields: ['Title__c'], forPrincipal: 'Admin' });
    assert.deepEqual(built.excludedByFls, []);
    assert.ok(built.warnings.some((w) => /no field permissions, so nothing was filtered for "Admin"/.test(w)), built.warnings.join('\n'));
    assert.ok(!built.warnings.some((w) => /every permissionable field was excluded/.test(w)));
  });

  it('still warns that every field was excluded when a misspelt principal drops fields', async () => {
    const index = new ModelIndex(await loadDemo());
    const built = buildSoql(index, { object: 'Invoice__c', fields: ['Id', 'Name', 'Total__c'], forPrincipal: 'Nobody At All' });
    assert.ok(built.excludedByFls.length > 0);
    assert.ok(built.warnings.some((w) => /every permissionable field was excluded/.test(w)));
  });
});

describe('Recent Items', () => {
  // Salesforce adds a record read through sObject Rows to Recent Items unless Sforce-Mru says not to.
  it('sends Sforce-Mru: updateMru=false on every rest-get, soql-run and sosl-run request', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push(init?.headers);
      const body = url.endsWith('/services/data/')
        ? [{ version: '62.0', url: '/services/data/v62.0' }]
        : url.includes('/search')
          ? { searchRecords: [] }
          : { totalSize: 0, done: true, records: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) } as any;
    };
    await restGet({ ...creds, fetch, path: '/services/data/v62.0/sobjects/Account/001000000000001AAA' });
    await executeSoql({ ...creds, fetch, query: 'SELECT Id FROM Account' });
    await executeSosl({ ...creds, fetch, search: 'FIND {acme} RETURNING Account(Id)' });
    assert.ok(seen.length >= 3);
    for (const headers of seen) assert.equal(headers?.['Sforce-Mru'], 'updateMru=false');
  });

  it('sends it on every live-load request too', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const fetch: FetchLike = (url, init) => {
      seen.push(init?.headers);
      return demoFetch(url, init);
    };
    await loadLive({ ...creds, fetch, retryDelayMs: 0, objects: ['Account'] });
    assert.ok(seen.length > 0);
    for (const headers of seen) assert.equal(headers?.['Sforce-Mru'], 'updateMru=false');
  });
});
