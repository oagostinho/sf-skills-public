import type { SharingAxis, SharingEvidence, SharingEvidenceSource, SharingLevel } from './model.ts';
import { unknownAxis } from './model.ts';

// Salesforce names the same sharing default differently per API:
//   Metadata API (object XML):   Private, Read, ReadWrite, ReadWriteTransfer, FullAccess, ReadSelect, ControlledBy*
//   Tooling EntityDefinition:    None, Read, Edit, ReadEditTransfer, All, ReadSelect, ControlledBy*
//   Organization.Default*Access: None, Read, Edit, ReadEditTransfer, All, ReadSelect, ControlledByParent,
//                                and calendar-only values (HideDetails, ..., AllowEdits)
const RAW_TO_LEVEL: Record<string, SharingLevel> = {
  private: 'Private',
  none: 'Private',
  noaccess: 'Private',
  read: 'Read',
  readwrite: 'ReadWrite',
  edit: 'ReadWrite',
  readwritetransfer: 'ReadWriteTransfer',
  readedittransfer: 'ReadWriteTransfer',
  fullaccess: 'FullAccess',
  all: 'FullAccess',
  readselect: 'ReadSelect',
  controlledbyparent: 'ControlledByParent',
  controlledbycampaign: 'ControlledByCampaign',
  controlledbyleadorcontact: 'ControlledByLeadOrContact',
  hidedetails: 'HideDetails',
  hidedetailsinsert: 'HideDetailsInsert',
  showdetails: 'ShowDetails',
  showdetailsinsert: 'ShowDetailsInsert',
  allowedits: 'AllowEdits',
};

export function normaliseSharingValue(raw: string): SharingLevel {
  // hasOwn: the key is a value read from a file, and "constructor" must not resolve to anything.
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(RAW_TO_LEVEL, key) ? RAW_TO_LEVEL[key]! : 'Unknown';
}

export function evidence(source: SharingEvidenceSource, raw: string, ref: string): SharingEvidence {
  return { source, raw, level: normaliseSharingValue(raw), ref };
}

/** Organization fields that hold the internal default of a standard object. */
export const ORGANIZATION_DEFAULT_FIELDS: Record<string, string> = {
  DefaultAccountAccess: 'Account',
  DefaultContactAccess: 'Contact',
  DefaultOpportunityAccess: 'Opportunity',
  DefaultLeadAccess: 'Lead',
  DefaultCaseAccess: 'Case',
  DefaultCampaignAccess: 'Campaign',
  DefaultPricebookAccess: 'Pricebook2',
  // DefaultCalendarAccess is left out on purpose: it governs who sees whose calendar, not the
  // record sharing default of Event, so pairing it with EntityDefinition would report false conflicts.
};

// When sources disagree, trust them in this order. The object's own metadata XML is what Setup
// deploys. Organization.Default*Access mirrors the Sharing Settings page. EntityDefinition is last
// because it is known to report "None" (Private) for objects Setup shows as Controlled by Parent.
const TRUST: SharingEvidenceSource[] = ['metadataXml', 'organization', 'entityDefinition'];

const SOURCE_NAME: Record<SharingEvidenceSource, string> = {
  metadataXml: 'object metadata XML',
  organization: 'Organization.Default*Access',
  entityDefinition: 'Tooling EntityDefinition',
};

/**
 * Turns the evidence for one axis (internal or external) into a single answer while keeping every
 * piece of evidence. Never invents a value: no usable evidence means Unknown.
 */
export function reconcile(all: SharingEvidence[], unknownNote?: string): SharingAxis {
  if (all.length === 0) return unknownAxis(unknownNote);
  const readable = all.filter((e) => e.level !== 'Unknown');
  if (readable.length === 0) {
    return {
      level: 'Unknown',
      status: 'unknown',
      evidence: all,
      note: `The source gave a value this tool does not recognise: ${all.map((e) => `"${e.raw}"`).join(', ')}.`,
    };
  }
  const levels = new Set(readable.map((e) => e.level));
  if (levels.size === 1) return { level: readable[0]!.level, status: 'declared', evidence: all };

  const trusted = [...readable].sort((a, b) => TRUST.indexOf(a.source) - TRUST.indexOf(b.source))[0]!;
  const others = readable.filter((e) => e.level !== trusted.level);
  const parts = [
    `Sources disagree: ${SOURCE_NAME[trusted.source]} says ${trusted.level} ("${trusted.raw}"), ` +
      others.map((e) => `${SOURCE_NAME[e.source]} says ${e.level} ("${e.raw}")`).join(', ') +
      `. Reporting ${trusted.level} because ${SOURCE_NAME[trusted.source]} is the more reliable source.`,
  ];
  if (
    trusted.level === 'ControlledByParent' &&
    others.some((e) => e.source === 'entityDefinition')
  ) {
    parts.push(
      'This matches a known Salesforce behaviour: EntityDefinition often returns "None" or the parent\'s sharing level for objects that Setup shows as Controlled by Parent.',
    );
  }
  parts.push('Confirm in Setup > Sharing Settings before relying on it.');
  return { level: trusted.level, status: 'conflict', evidence: all, note: parts.join(' ') };
}

export const EXTERNAL_UNKNOWN_NOTE =
  'No source states an external default for this object. It is not inferred from the internal default: ' +
  'the external sharing model may be disabled in the org, or may not apply to this object.';
