import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import type { Field, OrgModel, Relationship, SharingLevel, SObject } from '../src/core/model.ts';
import { evidence, normaliseSharingValue, reconcile } from '../src/core/sharing.ts';
import { loadMetadata } from '../src/core/ingest/metadata.ts';
import type { FetchLike } from '../src/core/ingest/live.ts';
import { loadLive, validateInstanceUrl } from '../src/core/ingest/live.ts';
import { demoFetch, loadDemo } from '../src/core/ingest/demo.ts';
import { ModelIndex, neighbourhood, sharingReport } from '../src/core/query.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_PROJECT = path.resolve(HERE, '..', '..', 'examples', 'sfdx-project');
const EXAMPLE_OBJECTS_DIR = path.join(EXAMPLE_PROJECT, 'force-app', 'main', 'default', 'objects');

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) assert.fail(`Expected ${label} to be defined`);
  return value;
}

function getObject(model: OrgModel, apiName: string): SObject {
  return must(
    model.objects.find((o) => o.apiName === apiName),
    `object ${apiName}`,
  );
}

function getField(obj: SObject, apiName: string): Field {
  return must(
    obj.fields.find((f) => f.apiName === apiName),
    `field ${obj.apiName}.${apiName}`,
  );
}

function getEdge(model: OrgModel, from: string, field: string, to: string): Relationship {
  return must(
    model.relationships.find((r) => r.from === from && r.field === field && r.to === to),
    `relationship ${from}.${field} -> ${to}`,
  );
}

async function collectZipEntries(root: string, dir = root, out: Zippable = {}): Promise<Zippable> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectZipEntries(root, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(root, full).split(path.sep).join('/');
      out[rel] = strToU8(await readFile(full, 'utf8'));
    }
  }
  return out;
}

describe('sharing.ts', () => {
  it('normaliseSharingValue maps every raw value spelling across Metadata API, EntityDefinition, and Organization', () => {
    const cases: Array<[string, SharingLevel]> = [
      ['Private', 'Private'],
      ['None', 'Private'],
      ['Read', 'Read'],
      ['ReadWrite', 'ReadWrite'],
      ['Edit', 'ReadWrite'],
      ['ReadWriteTransfer', 'ReadWriteTransfer'],
      ['ReadEditTransfer', 'ReadWriteTransfer'],
      ['FullAccess', 'FullAccess'],
      ['All', 'FullAccess'],
      ['ReadSelect', 'ReadSelect'],
      ['ControlledByParent', 'ControlledByParent'],
      ['ControlledByCampaign', 'ControlledByCampaign'],
      ['ControlledByLeadOrContact', 'ControlledByLeadOrContact'],
      ['HideDetails', 'HideDetails'],
      ['HideDetailsInsert', 'HideDetailsInsert'],
      ['ShowDetails', 'ShowDetails'],
      ['ShowDetailsInsert', 'ShowDetailsInsert'],
      ['AllowEdits', 'AllowEdits'],
      ['  readwrite  ', 'ReadWrite'],
      ['NONE', 'Private'],
      ['controlledbyparent', 'ControlledByParent'],
      ['UnrecognisedValue', 'Unknown'],
      ['', 'Unknown'],
    ];
    for (const [raw, expected] of cases) {
      assert.equal(normaliseSharingValue(raw), expected, `expected "${raw}" to map to ${expected}`);
    }
  });

  it('reconcile returns unknown status when given no evidence', () => {
    const plain = reconcile([]);
    assert.deepStrictEqual(plain, { level: 'Unknown', status: 'unknown', evidence: [] });

    const withNote = reconcile([], 'No source stated a value.');
    assert.deepStrictEqual(withNote, {
      level: 'Unknown',
      status: 'unknown',
      evidence: [],
      note: 'No source stated a value.',
    });
  });

  it('reconcile returns declared status and keeps all evidence when sources agree', () => {
    const items = [
      evidence('organization', 'Edit', 'SOQL Organization.DefaultAccountAccess'),
      evidence('entityDefinition', 'Edit', "Tooling EntityDefinition.InternalSharingModel WHERE QualifiedApiName = 'Account'"),
      evidence('metadataXml', 'ReadWrite', 'objects/Account/Account.object-meta.xml <sharingModel>'),
    ];
    const axis = reconcile(items);
    assert.equal(axis.level, 'ReadWrite');
    assert.equal(axis.status, 'declared');
    assert.deepStrictEqual(axis.evidence, items);
    assert.equal(axis.note, undefined);
  });

  it('reconcile resolves the Contact conflict (organization ControlledByParent vs entityDefinition None)', () => {
    const edItem = evidence(
      'entityDefinition',
      'None',
      "Tooling EntityDefinition.InternalSharingModel WHERE QualifiedApiName = 'Contact'",
    );
    const orgItem = evidence('organization', 'ControlledByParent', 'SOQL Organization.DefaultContactAccess');

    // Pass entityDefinition first to verify precedence does not depend on array order.
    const axis = reconcile([edItem, orgItem]);
    assert.equal(axis.level, 'ControlledByParent');
    assert.equal(axis.status, 'conflict');
    assert.equal(axis.evidence.length, 2);
    assert.deepStrictEqual(axis.evidence, [edItem, orgItem]);
    assert.ok(axis.note && axis.note.includes('ControlledByParent') && axis.note.includes('None'));
  });

  it('reconcile returns unknown status and keeps evidence for an unrecognised raw value', () => {
    const item = evidence('entityDefinition', 'CustomMagicSharing', 'Tooling EntityDefinition');
    assert.equal(item.level, 'Unknown');

    const axis = reconcile([item]);
    assert.equal(axis.level, 'Unknown');
    assert.equal(axis.status, 'unknown');
    assert.deepStrictEqual(axis.evidence, [item]);
    assert.ok(axis.note && axis.note.includes('CustomMagicSharing'));
  });
});

describe('ingest/metadata.ts', () => {
  it('loadMetadata loads objects, field kinds, and MasterDetail required/cascadeDelete defaults from the example project', async () => {
    const model = await loadMetadata(EXAMPLE_PROJECT);

    assert.equal(model.source.type, 'sfdx');
    assert.equal(model.source.synthetic, false);

    const nonStubNames = model.objects.filter((o) => !o.stub).map((o) => o.apiName);
    assert.deepStrictEqual(nonStubNames, ['Account', 'Contact', 'Invoice__c', 'Milestone__c', 'Project__c']);

    const account = getObject(model, 'Account');
    const project = getObject(model, 'Project__c');
    const milestone = getObject(model, 'Milestone__c');
    const invoice = getObject(model, 'Invoice__c');

    assert.equal(account.kind, 'standard');
    assert.equal(project.kind, 'custom');
    assert.equal(milestone.kind, 'custom');
    assert.equal(invoice.kind, 'custom');

    const tier = getField(account, 'Tier__c');
    assert.equal(tier.type, 'Text');
    assert.equal(tier.length, 30);
    assert.equal(tier.custom, true);

    const projectAccount = getField(project, 'Account__c');
    assert.equal(projectAccount.type, 'Lookup');
    assert.equal(projectAccount.relationshipKind, 'lookup');
    assert.deepStrictEqual(projectAccount.referenceTo, ['Account']);
    assert.equal(projectAccount.required, true);
    assert.equal(projectAccount.cascadeDelete, false);

    const projectCode = getField(project, 'Project_Code__c');
    assert.equal(projectCode.unique, true);
    assert.equal(projectCode.externalId, true);

    const milestoneProject = getField(milestone, 'Project__c');
    assert.equal(milestoneProject.type, 'MasterDetail');
    assert.equal(milestoneProject.relationshipKind, 'masterDetail');
    assert.deepStrictEqual(milestoneProject.referenceTo, ['Project__c']);
    assert.equal(milestoneProject.required, true);
    assert.equal(milestoneProject.cascadeDelete, true);

    const mdEdge = getEdge(model, 'Milestone__c', 'Project__c', 'Project__c');
    assert.equal(mdEdge.kind, 'masterDetail');
    assert.equal(mdEdge.required, true);
    assert.equal(mdEdge.cascadeDelete, true);

    const invoiceAccountEdge = getEdge(model, 'Invoice__c', 'Account__c', 'Account');
    assert.equal(invoiceAccountEdge.kind, 'lookup');
    assert.equal(invoiceAccountEdge.required, true);
    assert.equal(invoiceAccountEdge.cascadeDelete, false);

    const invoiceProjectEdge = getEdge(model, 'Invoice__c', 'Project__c', 'Project__c');
    assert.equal(invoiceProjectEdge.kind, 'lookup');
    assert.equal(invoiceProjectEdge.required, false);
    assert.equal(invoiceProjectEdge.cascadeDelete, false);

    const totalWithTax = getField(invoice, 'Total_With_Tax__c');
    assert.equal(totalWithTax.calculated, true);
  });

  it('loadMetadata records internal and external evidence with file refs and never copies internal to absent external', async () => {
    const model = await loadMetadata(EXAMPLE_PROJECT);

    const project = getObject(model, 'Project__c');
    assert.equal(project.sharing.internal.level, 'ReadWrite');
    assert.equal(project.sharing.internal.status, 'declared');
    assert.equal(project.sharing.internal.evidence.length, 1);
    const projIntEv = must(project.sharing.internal.evidence[0], 'Project__c internal evidence');
    assert.equal(projIntEv.source, 'metadataXml');
    assert.equal(projIntEv.raw, 'ReadWrite');
    assert.match(projIntEv.ref, /Project__c\/Project__c\.object-meta\.xml <sharingModel>$/);

    assert.equal(project.sharing.external.level, 'Read');
    assert.equal(project.sharing.external.status, 'declared');
    assert.equal(project.sharing.external.evidence.length, 1);
    const projExtEv = must(project.sharing.external.evidence[0], 'Project__c external evidence');
    assert.equal(projExtEv.source, 'metadataXml');
    assert.equal(projExtEv.raw, 'Read');
    assert.match(projExtEv.ref, /Project__c\/Project__c\.object-meta\.xml <externalSharingModel>$/);

    const invoice = getObject(model, 'Invoice__c');
    assert.equal(invoice.sharing.internal.level, 'Private');
    assert.equal(invoice.sharing.internal.status, 'declared');
    assert.equal(invoice.sharing.external.level, 'Private');
    assert.equal(invoice.sharing.external.status, 'declared');

    const milestone = getObject(model, 'Milestone__c');
    assert.equal(milestone.sharing.internal.level, 'ControlledByParent');
    assert.equal(milestone.sharing.internal.status, 'declared');
    assert.equal(milestone.sharing.external.level, 'Unknown');
    assert.equal(milestone.sharing.external.status, 'unknown');
    assert.equal(milestone.sharing.external.evidence.length, 0);
    assert.ok(milestone.sharing.external.note);

    const account = getObject(model, 'Account');
    assert.equal(account.sharing.internal.level, 'Read');
    assert.equal(account.sharing.internal.status, 'declared');
    assert.equal(account.sharing.external.level, 'Unknown');
    assert.equal(account.sharing.external.status, 'unknown');
    assert.equal(account.sharing.external.evidence.length, 0);
  });

  it('loadMetadata creates stubs for absent targets, handles field-only objects, and resolves controlledBy', async () => {
    const model = await loadMetadata(EXAMPLE_PROJECT);

    const regionStub = getObject(model, 'Region__c');
    assert.equal(regionStub.stub, true);
    assert.equal(regionStub.fieldsLoaded, false);
    assert.equal(regionStub.kind, 'custom');
    assert.equal(regionStub.fields.length, 0);
    assert.equal(regionStub.sharing.internal.level, 'Unknown');
    assert.equal(regionStub.sharing.external.level, 'Unknown');
    assert.ok(model.warnings.some((w) => w.includes('Region__c')));

    const contact = getObject(model, 'Contact');
    assert.equal(contact.stub, false);
    assert.equal(contact.fieldsLoaded, true);
    assert.equal(contact.label, null);
    assert.equal(getField(contact, 'LinkedIn_Url__c').type, 'Url');
    assert.equal(contact.sharing.internal.level, 'Unknown');
    assert.equal(contact.sharing.internal.status, 'unknown');
    assert.equal(contact.sharing.external.level, 'Unknown');
    assert.equal(contact.sharing.external.status, 'unknown');

    const milestone = getObject(model, 'Milestone__c');
    assert.deepStrictEqual(milestone.sharing.controlledBy, ['Project__c']);
  });

  it('loadMetadata decodes standard XML entities in labels and descriptions', async () => {
    const model = await loadMetadata(EXAMPLE_PROJECT);
    const project = getObject(model, 'Project__c');
    assert.equal(project.label, 'R&D Project');
    assert.equal(project.description, 'Tracks client & internal delivery projects.');
  });

  it('loadMetadata maps XML <relationshipName> to childRelationshipName rather than parent lookup relationshipName', async () => {
    const model = await loadMetadata(EXAMPLE_PROJECT);
    const mdEdge = getEdge(model, 'Milestone__c', 'Project__c', 'Project__c');
    assert.equal(mdEdge.relationshipName, 'Project__r');
    assert.equal(mdEdge.childRelationshipName, 'Milestones__r');
  });

  it('loadMetadata reads a zip archive of the example project built with fflate zipSync', async () => {
    const dirModel = await loadMetadata(EXAMPLE_PROJECT);
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-zip-'));
    try {
      const zipPath = path.join(dir, 'sfdx-project.zip');
      const entries = await collectZipEntries(EXAMPLE_PROJECT);
      await writeFile(zipPath, zipSync(entries));

      const zipModel = await loadMetadata(zipPath);
      assert.equal(zipModel.source.type, 'sfdx');
      assert.deepStrictEqual(zipModel.objects, dirModel.objects);
      assert.deepStrictEqual(zipModel.relationships, dirModel.relationships);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('loadMetadata reads a zip of a bare objects folder without a leading objects/ segment', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-bare-zip-'));
    try {
      const zipPath = path.join(dir, 'objects-only.zip');
      const entries = await collectZipEntries(EXAMPLE_OBJECTS_DIR);
      await writeFile(zipPath, zipSync(entries));

      const zipModel = await loadMetadata(zipPath);
      const nonStubNames = zipModel.objects.filter((o) => !o.stub).map((o) => o.apiName);
      assert.deepStrictEqual(nonStubNames, ['Account', 'Contact', 'Invoice__c', 'Milestone__c', 'Project__c']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ingest/live.ts (via demo.ts and fake fetch)', () => {
  it('loadDemo emits one polymorphic edge per target for Task.WhoId and Task.WhatId', async () => {
    const model = await loadDemo();

    const whoEdges = model.relationships.filter((r) => r.from === 'Task' && r.field === 'WhoId');
    assert.deepStrictEqual(
      whoEdges.map((r) => r.to).sort(),
      ['Contact', 'Lead'],
    );
    assert.ok(whoEdges.every((r) => r.polymorphic));

    const whatEdges = model.relationships.filter((r) => r.from === 'Task' && r.field === 'WhatId');
    assert.deepStrictEqual(
      whatEdges.map((r) => r.to).sort(),
      ['Account', 'Campaign', 'Case', 'Opportunity', 'Project__c'],
    );
    assert.ok(whatEdges.every((r) => r.polymorphic));
  });

  it('loadDemo resolves Contact internal sharing conflict to ControlledByParent with both evidence items', async () => {
    const model = await loadDemo();
    const contact = getObject(model, 'Contact');

    assert.equal(contact.sharing.internal.level, 'ControlledByParent');
    assert.equal(contact.sharing.internal.status, 'conflict');
    assert.equal(contact.sharing.internal.evidence.length, 2);

    const orgEv = contact.sharing.internal.evidence.find((e) => e.source === 'organization');
    const edEv = contact.sharing.internal.evidence.find((e) => e.source === 'entityDefinition');
    assert.equal(must(orgEv, 'organization evidence').raw, 'ControlledByParent');
    assert.equal(must(edEv, 'entityDefinition evidence').raw, 'None');
    assert.deepStrictEqual(contact.sharing.controlledBy, ['Account']);
  });

  it('loadDemo does not create a false conflict on Event from Organization.DefaultCalendarAccess', async () => {
    const model = await loadDemo();
    const event = getObject(model, 'Event');
    assert.equal(event.sharing.internal.level, 'ControlledByParent');
    assert.equal(event.sharing.internal.status, 'declared');
  });

  it('loadDemo models junction object Assignment__c with two masterDetail edges and populates childRelationshipName', async () => {
    const model = await loadDemo();
    const assignment = getObject(model, 'Assignment__c');

    const mdEdges = model.relationships.filter((r) => r.from === 'Assignment__c' && r.kind === 'masterDetail');
    assert.equal(mdEdges.length, 2);
    assert.deepStrictEqual(
      mdEdges.map((r) => r.to).sort(),
      ['Contact', 'Project__c'],
    );
    assert.ok(mdEdges.every((r) => r.required && r.cascadeDelete));
    assert.deepStrictEqual([...assignment.sharing.controlledBy].sort(), ['Contact', 'Project__c']);

    const milestoneEdge = getEdge(model, 'Milestone__c', 'Project__c', 'Project__c');
    assert.equal(milestoneEdge.childRelationshipName, 'Milestones__r');

    const contactAccountEdge = getEdge(model, 'Contact', 'AccountId', 'Account');
    assert.equal(contactAccountEdge.childRelationshipName, 'Contacts');
  });

  it('loadDemo excludes system objects by default and includes them with includeSystem: true', async () => {
    const defaultModel = await loadDemo();
    assert.equal(
      defaultModel.objects.find((o) => o.apiName === 'AccountShare'),
      undefined,
    );
    assert.equal(
      defaultModel.objects.find((o) => o.apiName === 'Project__Share'),
      undefined,
    );
    assert.ok(defaultModel.warnings.some((w) => w.includes('system object')));

    const withSystem = await loadDemo({ includeSystem: true });
    assert.equal(getObject(withSystem, 'AccountShare').kind, 'system');
    assert.equal(getObject(withSystem, 'Project__Share').kind, 'system');
  });

  it('loadDemo classifies customSetting, customMetadata (__mdt), and platformEvent (__e) kinds', async () => {
    const model = await loadDemo();
    assert.equal(getObject(model, 'App_Settings__c').kind, 'customSetting');
    assert.equal(getObject(model, 'Feature_Flag__mdt').kind, 'customMetadata');
    assert.equal(getObject(model, 'Order_Shipped__e').kind, 'platformEvent');

    const payment = getObject(model, 'billing__Payment__c');
    assert.equal(payment.kind, 'custom');
    assert.equal(payment.namespace, 'billing');
  });

  it('validateInstanceUrl accepts https Salesforce hosts and rejects http and non-Salesforce hosts', () => {
    assert.equal(validateInstanceUrl('https://demo.my.salesforce.com'), 'https://demo.my.salesforce.com');
    assert.equal(
      validateInstanceUrl('https://acme--uat.sandbox.my.salesforce.com/services/data/v62.0'),
      'https://acme--uat.sandbox.my.salesforce.com',
    );
    assert.equal(validateInstanceUrl('https://acme.force.com'), 'https://acme.force.com');
    assert.equal(validateInstanceUrl('https://agency.my.salesforce.mil'), 'https://agency.my.salesforce.mil');
    assert.equal(validateInstanceUrl('https://corp.cloudforce.com'), 'https://corp.cloudforce.com');
    assert.equal(validateInstanceUrl('https://cn.sfcrmproducts.cn'), 'https://cn.sfcrmproducts.cn');

    const rejected = [
      'http://demo.my.salesforce.com',
      'https://example.com',
      'https://salesforce.com.evil.com',
      'https://not-salesforce.com',
      'ftp://demo.my.salesforce.com',
      'not a url',
    ];
    for (const url of rejected) {
      assert.throws(() => validateInstanceUrl(url), Error, `expected validateInstanceUrl to reject ${url}`);
    }
  });

  it('loadLive sends only GET requests or POSTs to /composite whose subrequests are all GET', async () => {
    const recorded: Array<{ method: string; url: string; body?: string }> = [];
    const recordingFetch: FetchLike = async (url, init) => {
      recorded.push({ method: init?.method ?? 'GET', url, body: init?.body });
      return demoFetch(url, init);
    };

    await loadLive({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'test-token',
      fetch: recordingFetch,
      retryDelayMs: 0,
    });

    assert.ok(recorded.length > 0, 'expected at least one HTTP request');
    let compositePosts = 0;

    for (const req of recorded) {
      const { pathname } = new URL(req.url);
      if (req.method === 'GET') continue;

      assert.equal(req.method, 'POST', `unexpected HTTP method ${req.method} for ${pathname}`);
      assert.match(pathname, /\/composite$/, `POST must only target /composite, got ${pathname}`);
      compositePosts++;

      const parsed = JSON.parse(req.body ?? '{}') as {
        compositeRequest?: Array<{ method?: string; url?: string }>;
      };
      const subrequests = parsed.compositeRequest;
      if (!Array.isArray(subrequests) || subrequests.length === 0) {
        assert.fail('composite POST must contain compositeRequest entries');
      }
      for (const sub of subrequests) {
        assert.equal(sub.method, 'GET', `composite subrequest must be GET, got ${String(sub.method)}`);
      }
    }

    assert.ok(compositePosts > 0, 'expected at least one /composite POST for describes');
  });

  it('loadLive retries a 429 response and succeeds on the next attempt', async () => {
    let sobjectsAttempts = 0;
    const retryingFetch: FetchLike = async (url, init) => {
      const { pathname } = new URL(url);
      if (/\/sobjects$/.test(pathname)) {
        sobjectsAttempts++;
        if (sobjectsAttempts === 1) {
          return {
            status: 429,
            ok: false,
            text: async () => JSON.stringify([{ errorCode: 'REQUEST_LIMIT_EXCEEDED', message: 'Too many requests' }]),
          };
        }
      }
      return demoFetch(url, init);
    };

    const model = await loadLive({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'test-token',
      fetch: retryingFetch,
      retryDelayMs: 0,
    });

    assert.equal(sobjectsAttempts, 2);
    assert.equal(getObject(model, 'Account').apiName, 'Account');
  });

  it('loadLive reads cascadeDelete from parent childRelationships and classifies External Lookup on non-external objects', async () => {
    const describes: Record<string, unknown> = {
      Account: {
        name: 'Account',
        label: 'Account',
        custom: false,
        customSetting: false,
        keyPrefix: '001',
        fields: [
          { name: 'Id', label: 'Account ID', type: 'id', custom: false, nillable: false, defaultedOnCreate: true },
          {
            name: 'External_Order__c',
            label: 'External Order',
            type: 'reference',
            custom: true,
            nillable: true,
            referenceTo: ['External_Order__x'],
            relationshipName: 'External_Order__r',
            relationshipOrder: null,
            referenceTargetField: 'ExternalId',
          },
        ],
        childRelationships: [
          { childSObject: 'Opportunity', field: 'AccountId', cascadeDelete: true, relationshipName: 'Opportunities' },
        ],
      },
      Opportunity: {
        name: 'Opportunity',
        label: 'Opportunity',
        custom: false,
        customSetting: false,
        keyPrefix: '006',
        fields: [
          { name: 'Id', label: 'Opportunity ID', type: 'id', custom: false, nillable: false, defaultedOnCreate: true },
          {
            // Real Salesforce field describes do NOT include a cascadeDelete property.
            name: 'AccountId',
            label: 'Account ID',
            type: 'reference',
            custom: false,
            nillable: true,
            referenceTo: ['Account'],
            relationshipName: 'Account',
            relationshipOrder: null,
          },
        ],
        childRelationships: [],
      },
      External_Order__x: {
        name: 'External_Order__x',
        label: 'External Order',
        custom: true,
        customSetting: false,
        keyPrefix: 'x00',
        fields: [
          { name: 'Id', label: 'ID', type: 'id', custom: false, nillable: false, defaultedOnCreate: true },
          { name: 'ExternalId', label: 'External ID', type: 'string', custom: false, nillable: true },
        ],
        childRelationships: [],
      },
    };

    const jsonResp = (body: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) });
    const fakeFetch: FetchLike = async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && pathname === '/services/data/') return jsonResp([{ version: '62.0' }]);
      if (method === 'GET' && /\/sobjects$/.test(pathname)) {
        return jsonResp({
          sobjects: [
            { name: 'Account', label: 'Account', custom: false, customSetting: false, keyPrefix: '001' },
            { name: 'Opportunity', label: 'Opportunity', custom: false, customSetting: false, keyPrefix: '006' },
            { name: 'External_Order__x', label: 'External Order', custom: true, customSetting: false, keyPrefix: 'x00' },
          ],
        });
      }
      if (method === 'POST' && /\/composite$/.test(pathname)) {
        const body = JSON.parse(init?.body ?? '{}') as {
          compositeRequest: Array<{ url: string; referenceId: string }>;
        };
        return jsonResp({
          compositeResponse: body.compositeRequest.map((r) => {
            const name = decodeURIComponent(/\/sobjects\/([^/]+)\/describe$/.exec(r.url)?.[1] ?? '');
            return { referenceId: r.referenceId, httpStatusCode: 200, body: describes[name] };
          }),
        });
      }
      const q = searchParams.get('q') ?? '';
      if (method === 'GET' && /\/tooling\/query$/.test(pathname)) {
        return jsonResp({
          records: [
            { QualifiedApiName: 'Account', InternalSharingModel: 'Read', ExternalSharingModel: 'None' },
            { QualifiedApiName: 'Opportunity', InternalSharingModel: 'None', ExternalSharingModel: 'None' },
            { QualifiedApiName: 'External_Order__x', InternalSharingModel: null, ExternalSharingModel: null },
          ],
        });
      }
      if (method === 'GET' && /\/query$/.test(pathname) && q.includes('FROM Organization')) {
        return jsonResp({
          records: [{ Name: 'Test Org', IsSandbox: true, DefaultAccountAccess: 'Read', DefaultOpportunityAccess: 'None' }],
        });
      }
      return { status: 404, ok: false, text: async () => '[]' };
    };

    const model = await loadLive({
      instanceUrl: 'https://demo.my.salesforce.com',
      accessToken: 'test-token',
      fetch: fakeFetch,
      retryDelayMs: 0,
    });

    const oppAccountEdge = getEdge(model, 'Opportunity', 'AccountId', 'Account');
    assert.equal(oppAccountEdge.cascadeDelete, true);

    const extLookupEdge = getEdge(model, 'Account', 'External_Order__c', 'External_Order__x');
    assert.equal(extLookupEdge.kind, 'externalLookup');
  });
});

describe('query.ts', () => {
  it('ModelIndex.object looks up objects case-insensitively and suggests names on a miss', async () => {
    const index = new ModelIndex(await loadDemo());

    assert.equal(index.object('account').apiName, 'Account');
    assert.equal(index.object('PROJECT__C').apiName, 'Project__c');
    assert.equal(index.object('milestone__c').apiName, 'Milestone__c');

    assert.throws(() => index.object('Project'), /Did you mean:.*Project__c/);
    assert.throws(() => index.object('NoSuchObjectZzz'), /"objects" command/);
  });

  it('neighbourhood respects depth 0, 1, and 2', async () => {
    const index = new ModelIndex(await loadDemo());

    const d0 = neighbourhood(index, ['Milestone__c'], { depth: 0 });
    assert.deepStrictEqual(d0.objects, ['Milestone__c']);
    assert.equal(d0.truncated, false);
    assert.deepStrictEqual(d0.omitted, []);

    const d1 = neighbourhood(index, ['Milestone__c'], { depth: 1, hideAudit: true });
    assert.deepStrictEqual(d1.objects, ['Milestone__c', 'Project__c']);
    assert.equal(d1.truncated, false);
    assert.ok(d1.relationships.some((r) => r.from === 'Milestone__c' && r.to === 'Project__c'));

    const d2 = neighbourhood(index, ['Milestone__c'], { depth: 2, hideAudit: true });
    assert.equal(d2.truncated, false);
    for (const expected of ['Account', 'Assignment__c', 'Invoice__c', 'Milestone__c', 'Project__c', 'Region__c']) {
      assert.ok(d2.objects.includes(expected), `expected depth-2 neighbourhood to include ${expected}`);
    }
  });

  it('neighbourhood enforces maxObjects cap and reports truncated and omitted', async () => {
    const index = new ModelIndex(await loadDemo());

    const capped = neighbourhood(index, ['Account'], { depth: 1, maxObjects: 3, hideAudit: true });
    assert.equal(capped.objects.length, 3);
    assert.ok(capped.objects.includes('Account'));
    assert.equal(capped.truncated, true);
    assert.ok(capped.omitted.length > 0);

    const selected = new Set(capped.objects);
    for (const o of capped.omitted) {
      assert.equal(selected.has(o), false, `omitted object ${o} must not also be in objects`);
    }
    for (const r of capped.relationships) {
      assert.ok(selected.has(r.from) && selected.has(r.to), 'relationships must stay within selected objects');
    }
  });

  it('sharingReport summarises sharing defaults and lists the Contact conflict', async () => {
    const index = new ModelIndex(await loadDemo());
    const report = sharingReport(index);

    assert.ok(report.objectsConsidered > 0);

    const contactConflict = must(
      report.conflicts.find((c) => c.object === 'Contact'),
      'Contact in sharingReport conflicts',
    );
    assert.equal(contactConflict.axis, 'internal');
    assert.equal(contactConflict.level, 'ControlledByParent');
    assert.ok(contactConflict.note.length > 0);

    assert.ok(report.externalNotStated.includes('Region__c'));
    assert.ok(report.publicReadWrite.includes('Project__c'));
    assert.ok(report.publicReadWrite.includes('Campaign'));

    const contactCbp = report.controlledByParent.find((c) => c.object === 'Contact');
    assert.deepStrictEqual(must(contactCbp, 'Contact in controlledByParent').controlledBy, ['Account']);

    const milestoneCbp = report.controlledByParent.find((c) => c.object === 'Milestone__c');
    assert.deepStrictEqual(must(milestoneCbp, 'Milestone__c in controlledByParent').controlledBy, ['Project__c']);
  });
});
