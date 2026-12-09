// Regression tests for defects found in review that the other suites do not exercise.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { loadLive } from '../src/core/ingest/live.ts';
import { modelFromMetadataFiles } from '../src/core/ingest/metadata.ts';
import { toMermaid } from '../src/core/mermaid.ts';
import { ModelIndex, neighbourhood } from '../src/core/query.ts';
import { evidence, reconcile } from '../src/core/sharing.ts';

test('falls back to /composite/batch when /composite answers 200 but rejects every subrequest', async () => {
  const paths: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const { pathname } = new URL(url);
    paths.push(`${init?.method ?? 'GET'} ${pathname.replace(/^.*\/v[\d.]+/, '')}`);
    const body = JSON.parse(init?.body ?? '{}');
    if (pathname.endsWith('/composite')) {
      const rejected = body.compositeRequest.map((r: { referenceId: string }) => ({ referenceId: r.referenceId, httpStatusCode: 400, body: [{ errorCode: 'BAD_REQUEST', message: 'unsupported' }] }));
      return { status: 200, ok: true, text: async () => JSON.stringify({ compositeResponse: rejected }) };
    }
    if (pathname.endsWith('/composite/batch')) {
      // Answer the batch by replaying each subrequest against the demo org's composite endpoint.
      assert.ok(body.batchRequests.every((r: { method: string }) => r.method === 'GET'));
      const replay = await demoFetch(url.replace('/composite/batch', '/composite'), {
        method: 'POST',
        body: JSON.stringify({ compositeRequest: body.batchRequests.map((r: { url: string }, i: number) => ({ method: 'GET', url: `/services/data/${r.url}`, referenceId: `r${i}` })) }),
      });
      const parsed = JSON.parse(await replay.text());
      const results = parsed.compositeResponse.map((r: { httpStatusCode: number; body: unknown }) => ({ statusCode: r.httpStatusCode, result: r.body }));
      return { status: 200, ok: true, text: async () => JSON.stringify({ results }) };
    }
    return demoFetch(url, init);
  };
  const model = await loadLive({ instanceUrl: 'https://x.my.salesforce.com', accessToken: 't', fetch, retryDelayMs: 0 });
  assert.equal(paths.filter((p) => p === 'POST /composite').length, 1, 'composite is tried once, then abandoned');
  assert.ok(paths.includes('POST /composite/batch'));
  assert.ok(model.objects.find((o) => o.apiName === 'Account')!.fields.length > 0);
  assert.equal(model.warnings.filter((w) => w.includes('/composite/batch')).length, 1);
});

test('requested objects are matched case-insensitively and de-duplicated', async () => {
  const model = await loadLive({ instanceUrl: 'https://x.my.salesforce.com', accessToken: 't', fetch: demoFetch, retryDelayMs: 0, objects: ['account', 'Account', 'ACCOUNT', 'Nope__c'] });
  assert.deepEqual(model.objects.filter((o) => !o.stub).map((o) => o.apiName), ['Account']);
  assert.ok(model.warnings.some((w) => w.startsWith('Nope__c was requested')));
});

test('more start objects than the cap are reported as omitted, not silently kept', async () => {
  const index = new ModelIndex(await loadDemo());
  const n = neighbourhood(index, ['Account', 'Contact', 'Lead', 'Case'], { depth: 0, maxObjects: 2 });
  assert.deepEqual(n.objects, ['Account', 'Contact']);
  assert.equal(n.truncated, true);
  assert.deepEqual(n.omitted, ['Case', 'Lead']);
});

test('broken XML is skipped with a warning instead of producing a partial object', () => {
  const model = modelFromMetadataFiles(
    [
      { path: 'objects/Good__c/Good__c.object-meta.xml', text: '<CustomObject><label>Good</label><sharingModel>Private</sharingModel></CustomObject>' },
      { path: 'objects/Bad__c/Bad__c.object-meta.xml', text: '<CustomObject><label>Bad</label><sharingModel>Read' },
    ],
    { label: 't', location: null },
  );
  assert.deepEqual(model.objects.map((o) => o.apiName), ['Good__c']);
  assert.ok(model.warnings.some((w) => w.startsWith('Skipped objects/Bad__c/Bad__c.object-meta.xml: not valid XML')));
});

test('a truncated field list in Mermaid uses an attribute name that starts with a letter', async () => {
  const index = new ModelIndex(await loadDemo());
  const text = toMermaid(index, ['Opportunity'], [], { fields: 'all', maxFieldsPerObject: 3 });
  assert.match(text, /\n    more plus_\d+_more_fields\n/);
});

test('describe extraTypeInfo decides external and indirect lookups on external objects', async () => {
  const { fieldsFromDescribe } = await import('../src/core/ingest/live.ts');
  const ref = (name: string, to: string, extraTypeInfo: string | null) => ({ name, type: 'reference', referenceTo: [to], relationshipOrder: null, extraTypeInfo });
  const fields = fieldsFromDescribe('Shipment__x', { fields: [ref('Carrier__c', 'Carrier__x', 'externallookup'), ref('Account__c', 'Account', 'indirectlookup'), ref('Owner__c', 'User', null)] });
  assert.deepEqual(fields.map((f) => f.relationshipKind), ['externalLookup', 'indirectLookup', 'lookup']);
});

test('reconcile emits the known Salesforce note when EntityDefinition disagrees with ControlledByParent using parent sharing level', () => {
  const axis = reconcile([
    evidence('organization', 'ControlledByParent', 'SOQL Organization.DefaultContactAccess'),
    evidence('entityDefinition', 'ReadWrite', "Tooling EntityDefinition.InternalSharingModel WHERE QualifiedApiName = 'Contact'"),
  ]);
  assert.equal(axis.level, 'ControlledByParent');
  assert.equal(axis.status, 'conflict');
  assert.match(axis.note ?? '', /known Salesforce behaviour/);
});
