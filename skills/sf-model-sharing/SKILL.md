---
name: sf-model-sharing
description: Report Salesforce org-wide sharing defaults (OWD), internal and external, with the evidence each value was read from, including conflicts between sources and Controlled by Parent chains. Use for "what is the sharing model / OWD of Contact", "which objects are Public Read/Write", "audit external sharing", "why do two sources disagree".
---

# Org-wide sharing defaults with evidence

Sources: `--source sfdx --path <project, folder or zip>`, `--source snapshot --path <file.json>`, `--source live --target-org <alias>`; the other source flags are in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
node scripts/sf-model.mjs sharing --source snapshot --path org.model.json --objects Account,Contact,Project__c
node scripts/sf-model.mjs sharing-report --source snapshot --path org.model.json
```

- `sharing --objects A,B` gives, per object, `internal` and `external` axes (`level`, `status`, `evidence[]`, optional `note`) plus `controlledBy`.
- `sharing-report` counts objects per internal and external default (standard and custom objects only) and lists conflicting evidence, objects with no stated external default, Controlled by Parent objects with their parents, and objects every internal user can edit.

## How to interpret it

Each axis has a `status`:

- `declared`: a source states it. `evidence` lists the raw value and the file or query it came from.
- `conflict`: sources disagree, for example `EntityDefinition` says Private for Contact while `Organization.DefaultContactAccess` says Controlled by Parent. The report keeps both pieces of evidence and says which it trusts and why. Always show the user both.
- `unknown`: no source states it. **An external default that nobody states is Unknown. Never copy the internal default into it.** Do not guess.

Trust order when sources disagree, highest first:

| Source | Used for |
| --- | --- |
| Object metadata XML (`sharingModel`, `externalSharingModel`) | offline projects |
| `Organization.Default*Access` (Account, Contact, Opportunity, Lead, Case, Campaign, Pricebook2) | live orgs, internal only |
| Tooling `EntityDefinition` (`InternalSharingModel`, `ExternalSharingModel`) | live orgs, all objects |

`ControlledByParent` (and `ControlledByCampaign`, `ControlledByLeadOrContact`) objects inherit access from a master record. `controlledBy` lists the parent(s). Follow the chain before saying who can see a record.

## Limits

- Only org-wide defaults are covered. Record-level sharing rules, the role hierarchy, teams, and profile / permission-set **object** permissions are out of scope, so do not claim a user "can see" a record from OWD alone.
- Offline metadata lacks an external default whenever the object file omits `externalSharingModel`. That is reported as Unknown.
- To flag risky defaults across the whole model (permissive custom or external OWD, missing external values), run `sf-model-validate` (SF006, SF010, SF011).
