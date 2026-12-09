// A small invented org, served through a fake `fetch` so the demo exercises the same code path as a
// real org: composite describes, Tooling EntityDefinition, Organization, and their disagreements.
import type { OrgModel } from '../model.ts';
import type { FetchLike } from './live.ts';
import { loadLive } from './live.ts';

type Json = Record<string, any>;

interface RefOpts {
  /** Master-detail: sets relationshipOrder. */
  md?: boolean;
  required?: boolean;
  cascade?: boolean;
  rel?: string;
}

const base = (name: string, type: string, extra: Json = {}): Json => {
  const permissionable =
    typeof extra.permissionable === 'boolean'
      ? extra.permissionable
      : name !== 'Id' &&
        name !== 'OwnerId' &&
        extra.nillable !== false &&
        (extra.relationshipOrder === null || extra.relationshipOrder === undefined);
  return {
    name,
    label: name.replace(/__c$/, '').replace(/_/g, ' '),
    type,
    custom: name.endsWith('__c'),
    nillable: true,
    unique: false,
    externalId: false,
    calculated: false,
    defaultedOnCreate: false,
    permissionable,
    length: 0,
    precision: 0,
    scale: 0,
    referenceTo: [],
    relationshipName: null,
    relationshipOrder: null,
    cascadeDelete: false,
    inlineHelpText: null,
    ...extra,
  };
};

const id = () => base('Id', 'id', { nillable: false, defaultedOnCreate: true, length: 18 });
const text = (name: string, length = 255, extra: Json = {}) => base(name, 'string', { length, ...extra });
const num = (name: string, type = 'currency') => base(name, type, { precision: 18, scale: 2 });
const date = (name: string) => base(name, 'date');
const pick = (name: string, values?: string[]) =>
  base(name, 'picklist', {
    length: 255,
    ...(values
      ? {
          picklistValues: values.map((v, i) => ({
            value: v,
            label: v,
            active: true,
            defaultValue: i === 0,
          })),
        }
      : {}),
  });
const ref = (name: string, to: string | string[], o: RefOpts = {}) =>
  base(name, 'reference', {
    length: 18,
    referenceTo: Array.isArray(to) ? to : [to],
    relationshipName: o.rel ?? name.replace(/__c$/, '__r').replace(/Id$/, ''),
    relationshipOrder: o.md ? 0 : null,
    nillable: !(o.md || o.required),
    cascadeDelete: Boolean(o.md || o.cascade),
  });
const owner = (to: string[] = ['User']) => ref('OwnerId', to, { required: true, rel: 'Owner' });

interface DemoObject {
  label: string;
  fields: Json[];
  customSetting?: boolean;
  keyPrefix?: string;
  /** EntityDefinition values. undefined means the row has null for that column. */
  internal?: string;
  external?: string;
}

const OBJECTS: Record<string, DemoObject> = {
  Account: {
    label: 'Account', keyPrefix: '001', internal: 'Read', external: 'None',
    fields: [
      id(),
      text('Name', 255, { nillable: false }),
      pick('Industry', ['Agriculture', 'Finance', 'Technology']),
      num('AnnualRevenue'),
      base('BillingAddress', 'address', { permissionable: true }),
      text('BillingStreet', 255, { compoundFieldName: 'BillingAddress', permissionable: true }),
      ref('ParentId', 'Account'),
      owner(),
      ref('Region__c', 'Region__c'),
    ],
  },
  Contact: {
    // EntityDefinition says None while Organization says ControlledByParent: the documented mismatch.
    label: 'Contact', keyPrefix: '003', internal: 'None', external: 'None',
    fields: [id(), text('LastName', 80, { nillable: false }), text('Email', 80), ref('AccountId', 'Account', { cascade: true }), ref('ReportsToId', 'Contact'), owner()],
  },
  Opportunity: {
    label: 'Opportunity', keyPrefix: '006', internal: 'None', external: 'None',
    fields: [id(), text('Name', 120, { nillable: false }), pick('StageName', ['Prospecting', 'Qualification', 'Closed Won', 'Closed Lost']), num('Amount'), date('CloseDate'), ref('AccountId', 'Account', { cascade: true }), ref('CampaignId', 'Campaign'), ref('Pricebook2Id', 'Pricebook2'), owner()],
  },
  OpportunityLineItem: {
    label: 'Opportunity Product', keyPrefix: '00k', internal: 'ControlledByParent',
    fields: [id(), num('Quantity', 'double'), num('UnitPrice'), ref('OpportunityId', 'Opportunity', { required: true, cascade: true }), ref('PricebookEntryId', 'PricebookEntry'), ref('Product2Id', 'Product2')],
  },
  Product2: { label: 'Product', keyPrefix: '01t', internal: 'Read', fields: [id(), text('Name', 255, { nillable: false }), text('ProductCode')] },
  Pricebook2: { label: 'Price Book', keyPrefix: '01s', internal: 'ReadSelect', fields: [id(), text('Name', 255, { nillable: false })] },
  PricebookEntry: {
    label: 'Price Book Entry', keyPrefix: '01u', internal: 'ControlledByParent',
    fields: [id(), num('UnitPrice'), ref('Pricebook2Id', 'Pricebook2', { required: true, cascade: true }), ref('Product2Id', 'Product2', { required: true, cascade: true })],
  },
  Lead: { label: 'Lead', keyPrefix: '00Q', internal: 'ReadEditTransfer', external: 'None', fields: [id(), text('LastName', 80, { nillable: false }), text('Company', 255, { nillable: false }), pick('Status'), owner(['Group', 'User'])] },
  Case: {
    label: 'Case', keyPrefix: '500', internal: 'None', external: 'None',
    fields: [id(), text('Subject'), pick('Status'), ref('AccountId', 'Account'), ref('ContactId', 'Contact'), ref('AssetId', 'Asset'), ref('ParentId', 'Case'), owner(['Group', 'User'])],
  },
  Campaign: { label: 'Campaign', keyPrefix: '701', internal: 'All', external: 'None', fields: [id(), text('Name', 80, { nillable: false }), ref('ParentId', 'Campaign'), owner()] },
  CampaignMember: {
    label: 'Campaign Member', keyPrefix: '00v', internal: 'ControlledByCampaign',
    fields: [id(), pick('Status'), ref('CampaignId', 'Campaign', { required: true, cascade: true }), ref('LeadId', 'Lead', { cascade: true }), ref('ContactId', 'Contact', { cascade: true })],
  },
  Asset: { label: 'Asset', keyPrefix: '02i', internal: 'ControlledByParent', external: 'ControlledByParent', fields: [id(), text('Name', 255, { nillable: false }), ref('AccountId', 'Account', { cascade: true }), ref('ContactId', 'Contact'), ref('Product2Id', 'Product2')] },
  Task: {
    label: 'Task', keyPrefix: '00T', internal: 'ControlledByParent',
    fields: [id(), text('Subject'), date('ActivityDate'), ref('WhoId', ['Contact', 'Lead'], { rel: 'Who' }), ref('WhatId', ['Account', 'Campaign', 'Case', 'Opportunity', 'Project__c'], { rel: 'What' }), owner(['Group', 'User'])],
  },
  Event: {
    label: 'Event', keyPrefix: '00U', internal: 'ControlledByParent',
    fields: [id(), text('Subject'), ref('WhoId', ['Contact', 'Lead'], { rel: 'Who' }), ref('WhatId', ['Account', 'Campaign', 'Case', 'Opportunity', 'Project__c'], { rel: 'What' }), owner()],
  },
  User: {
    label: 'User', keyPrefix: '005', internal: 'Read', external: 'None',
    fields: [id(), text('Username', 80, { nillable: false, unique: true }), text('Email', 128, { nillable: false }), ref('ManagerId', 'User'), ref('Mentor__c', 'User'), ref('ProfileId', 'Profile', { required: true })],
  },
  Profile: { label: 'Profile', keyPrefix: '00e', fields: [id(), text('Name', 255, { nillable: false })] },
  Group: { label: 'Group', keyPrefix: '00G', fields: [id(), text('Name', 40, { nillable: false }), pick('Type')] },
  Region__c: {
    // No external value: the external sharing model does not apply here in this invented org.
    label: 'Region', keyPrefix: 'a00', internal: 'Read',
    fields: [id(), text('Name', 80, { nillable: false }), text('Code__c', 10, { unique: true, externalId: true }), owner()],
  },
  Project__c: {
    label: 'Project', keyPrefix: 'a01', internal: 'Edit', external: 'Read',
    fields: [id(), text('Name', 80, { nillable: false }), pick('Status__c'), date('Start_Date__c'), num('Budget__c'), ref('Account__c', 'Account', { required: true }), ref('Region__c', 'Region__c'), owner(['Group', 'User'])],
  },
  Milestone__c: {
    label: 'Milestone', keyPrefix: 'a02', internal: 'ControlledByParent', external: 'ControlledByParent',
    fields: [id(), text('Name', 80, { nillable: false }), date('Due_Date__c'), ref('Project__c', 'Project__c', { md: true })],
  },
  Assignment__c: {
    // Junction object: two master-detail parents.
    label: 'Assignment', keyPrefix: 'a03', internal: 'ControlledByParent', external: 'ControlledByParent',
    fields: [id(), text('Name', 80, { nillable: false }), text('Role__c', 80), ref('Project__c', 'Project__c', { md: true }), { ...ref('Contact__c', 'Contact', { md: true }), relationshipOrder: 1 }],
  },
  Invoice__c: {
    label: 'Invoice', keyPrefix: 'a04', internal: 'None', external: 'None',
    fields: [id(), text('Name', 80, { nillable: false }), num('Total__c'), date('Issued_On__c'), ref('Account__c', 'Account', { required: true }), ref('Project__c', 'Project__c'), owner()],
  },
  Invoice_Line__c: {
    label: 'Invoice Line', keyPrefix: 'a05', internal: 'ControlledByParent', external: 'ControlledByParent',
    fields: [id(), text('Name', 80, { nillable: false }), num('Amount__c'), ref('Invoice__c', 'Invoice__c', { md: true }), ref('Product__c', 'Product2')],
  },
  billing__Payment__c: {
    label: 'Payment', keyPrefix: 'a06', internal: 'None', external: 'None',
    fields: [id(), text('Name', 80, { nillable: false }), num('billing__Amount__c'), ref('billing__Invoice__c', 'Invoice__c'), owner()],
  },
  App_Settings__c: { label: 'App Settings', keyPrefix: 'a07', customSetting: true, fields: [id(), text('Name', 80), base('Enable_Sync__c', 'boolean', { nillable: false, defaultedOnCreate: true }), ref('SetupOwnerId', ['Organization', 'Profile', 'User'], { rel: 'SetupOwner' })] },
  Feature_Flag__mdt: { label: 'Feature Flag', keyPrefix: 'm00', fields: [id(), text('DeveloperName', 40, { nillable: false }), base('Enabled__c', 'boolean', { nillable: false, defaultedOnCreate: true })] },
  Order_Shipped__e: { label: 'Order Shipped', keyPrefix: 'e00', fields: [text('Tracking_Number__c', 80), text('ReplayId', 1000)] },
  AccountShare: { label: 'Account Share', keyPrefix: '00r', fields: [id(), ref('AccountId', 'Account', { required: true }), ref('UserOrGroupId', ['Group', 'User'], { required: true })] },
  Project__Share: { label: 'Share: Project', keyPrefix: null as unknown as string, fields: [id(), ref('ParentId', 'Project__c', { required: true }), ref('UserOrGroupId', ['Group', 'User'], { required: true })] },
};

const ORGANIZATION = {
  Name: 'Demo org (invented data)',
  IsSandbox: false,
  DefaultAccountAccess: 'Read',
  DefaultContactAccess: 'ControlledByParent',
  DefaultOpportunityAccess: 'None',
  DefaultLeadAccess: 'ReadEditTransfer',
  DefaultCaseAccess: 'None',
  DefaultCampaignAccess: 'All',
  DefaultPricebookAccess: 'ReadSelect',
  DefaultCalendarAccess: 'HideDetailsInsert',
};

function describe(name: string): Json {
  const o = OBJECTS[name]!;
  const childRelationships: Json[] = [];
  for (const [child, def] of Object.entries(OBJECTS)) {
    for (const f of def.fields) {
      if ((f.referenceTo as string[]).includes(name)) {
        const plural = `${child.replace(/__c$/, '').replace(/^.*__/, '')}s`.replace(/ys$/, 'ies');
        childRelationships.push({
          childSObject: child,
          field: f.name,
          cascadeDelete: f.cascadeDelete,
          // Polymorphic and owner lookups have no related list name, as in a real org. A custom field's
          // related list name ends in __r, also when the field is on a standard object (User.Mentor__c).
          relationshipName: f.referenceTo.length > 1 || f.name === 'OwnerId' ? null : (f.name as string).endsWith('__c') ? `${plural}__r` : plural,
        });
      }
    }
  }
  return {
    name,
    label: o.label,
    custom: name.includes('__'),
    customSetting: Boolean(o.customSetting),
    keyPrefix: o.keyPrefix ?? null,
    queryable: !name.endsWith('__e'),
    createable: !name.endsWith('__mdt'),
    updateable: !name.endsWith('__mdt') && !name.endsWith('__e'),
    deletable: !name.endsWith('__mdt') && !name.endsWith('__e'),
    searchable: !name.endsWith('__e'),
    triggerable: !name.endsWith('__mdt'),
    feedEnabled: name === 'Account' || name === 'Project__c',
    recordTypeInfos: [
      {
        developerName: 'Master',
        name: 'Master',
        recordTypeId: '012000000000000AAA',
        active: true,
        defaultRecordTypeMapping: true,
        master: true,
      },
    ],
    fields: o.fields,
    childRelationships,
  };
}

const json = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });

function buildDemoFieldPermissions(wantedObjects: Set<string> | null): Json[] {
  const records: Json[] = [];
  const pushPerm = (
    objName: string,
    fieldName: string,
    read: boolean,
    edit: boolean,
    parent: { name: string; label: string; isProfile: boolean; type: string; profileName?: string },
  ) => {
    records.push({
      Field: `${objName}.${fieldName}`,
      SobjectType: objName,
      PermissionsRead: read,
      PermissionsEdit: edit,
      ParentId: `0PSdemo_${parent.name}`,
      Parent: {
        Name: parent.name,
        Label: parent.label,
        IsOwnedByProfile: parent.isProfile,
        Type: parent.type,
        ...(parent.profileName ? { Profile: { Name: parent.profileName } } : {}),
      },
    });
  };

  for (const [objName, def] of Object.entries(OBJECTS)) {
    if (wantedObjects && !wantedObjects.has(objName)) continue;
    for (const f of def.fields) {
      if (!f.permissionable || f.compoundFieldName) continue;
      const fname = String(f.name);
      pushPerm(objName, fname, true, true, {
        name: 'Admin',
        label: 'System Administrator',
        isProfile: true,
        type: 'Profile',
        profileName: 'System Administrator',
      });
      if (fname !== 'Total__c') {
        pushPerm(objName, fname, true, !fname.endsWith('__c'), {
          name: 'Standard',
          label: 'Standard User',
          isProfile: true,
          type: 'Profile',
          profileName: 'Standard User',
        });
        pushPerm(objName, fname, true, false, {
          name: 'ReadOnly',
          label: 'Read Only',
          isProfile: true,
          type: 'Profile',
          profileName: 'Read Only',
        });
      }
      if (objName === 'Project__c' || objName === 'Milestone__c') {
        pushPerm(objName, fname, true, true, {
          name: 'Project_Manager',
          label: 'Project Manager',
          isProfile: false,
          type: 'Regular',
        });
      }
      if (objName === 'Account' || objName === 'Opportunity') {
        pushPerm(objName, fname, true, true, {
          name: 'Sales_Ops_Group',
          label: 'Sales Ops Group',
          isProfile: false,
          type: 'Group',
        });
      }
    }
  }
  return records;
}

/** A stand-in for `fetch` that answers the handful of read-only endpoints the live loader uses. */
export const demoFetch: FetchLike = async (url, init) => {
  const { pathname, searchParams } = new URL(url);
  const method = init?.method ?? 'GET';
  if (method === 'GET' && pathname === '/services/data/') return json(200, [{ version: '61.0' }, { version: '62.0' }]);
  if (method === 'GET' && /\/sobjects$/.test(pathname)) {
    return json(200, {
      sobjects: Object.entries(OBJECTS).map(([name, o]) => ({ name, label: o.label, custom: name.includes('__'), customSetting: Boolean(o.customSetting), keyPrefix: o.keyPrefix ?? null })),
    });
  }
  if (method === 'POST' && /\/composite$/.test(pathname)) {
    const body = JSON.parse(init?.body ?? '{}') as { compositeRequest: Array<{ method: string; url: string; referenceId: string }> };
    return json(200, {
      compositeResponse: body.compositeRequest.map((r) => {
        const name = decodeURIComponent(/\/sobjects\/([^/]+)\/describe$/.exec(r.url)?.[1] ?? '');
        if (r.method !== 'GET' || !OBJECTS[name]) return { referenceId: r.referenceId, httpStatusCode: 404, body: [{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }] };
        return { referenceId: r.referenceId, httpStatusCode: 200, body: describe(name) };
      }),
    });
  }
  if (method === 'GET' && /\/limits$/.test(pathname)) {
    return json(200, {
      DailyApiRequests: { Max: 15000, Remaining: 14200 },
      DataStorageMB: { Max: 5, Remaining: 4 },
      FileStorageMB: { Max: 20, Remaining: 19 },
    });
  }
  if (method === 'GET' && /\/search$/.test(pathname)) {
    return json(200, {
      searchRecords: [{ attributes: { type: 'Account' }, Id: '001000000000001AAA', Name: 'Acme Corp' }],
    });
  }
  const explain = searchParams.get('explain');
  if (method === 'GET' && /\/query$/.test(pathname) && explain) {
    return json(200, {
      cardinalityAndCostComputed: true,
      sourceQuery: explain,
      plans: [
        {
          leadingOperationType: 'Index',
          fields: ['Name'],
          cardinality: 1,
          sobjectCardinality: 100,
          relativeCost: 0.05,
          sobjectType: 'Account',
          notes: [],
        },
      ],
    });
  }
  const q = searchParams.get('q') ?? '';
  if (method === 'GET' && /\/tooling\/query$/.test(pathname) && q.includes('FROM EntityDefinition')) {
    const wanted = [...q.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    return json(200, {
      records: wanted
        .filter((n) => OBJECTS[n])
        .map((n) => ({ QualifiedApiName: n, InternalSharingModel: OBJECTS[n]!.internal ?? null, ExternalSharingModel: OBJECTS[n]!.external ?? null })),
    });
  }
  if (method === 'GET' && /\/query$/.test(pathname) && q.includes('FROM FieldPermissions')) {
    const wanted = q.includes('SobjectType IN') ? new Set([...q.matchAll(/'([^']+)'/g)].map((m) => m[1]!)) : null;
    return json(200, { records: buildDemoFieldPermissions(wanted) });
  }
  if (method === 'GET' && /\/query$/.test(pathname) && q.includes('FROM Organization')) return json(200, { records: [ORGANIZATION] });
  if (method === 'GET' && /\/query(?:All)?$/.test(pathname) && /^\s*SELECT\s+/i.test(q)) {
    return json(200, {
      totalSize: 1,
      done: true,
      records: [{ attributes: { type: 'Account' }, Id: '001000000000001AAA', Name: 'Acme Corp' }],
    });
  }
  return json(404, [{ errorCode: 'NOT_FOUND', message: `Demo org has no ${method} ${pathname}` }]);
};

export function loadDemo(options: { includeSystem?: boolean; includeFls?: boolean } = {}): Promise<OrgModel> {
  return loadLive({
    instanceUrl: 'https://demo.my.salesforce.com',
    accessToken: 'demo',
    fetch: demoFetch,
    synthetic: true,
    retryDelayMs: 0,
    ...options,
  });
}
