---
name: sf-model-fls
description: Inspect Salesforce Field-Level Security (FLS) across Profiles, Permission Sets and Permission Set Groups - who can read or edit a field, fields nobody can see, edit-without-read anomalies, broadly editable custom fields, compound-field inheritance. Use for "who can edit Account.Industry", "audit FLS", "which custom fields are hidden from everyone".
---

# Field-Level Security (FLS)

A live load reads `FieldPermissions` by default (not with `--no-fls`). An offline project reads the `profiles/*.profile(-meta.xml)` and `permissionsets/*.permissionset(-meta.xml)` files in the source.

Sources: `--source sfdx --path <project, folder or zip>`, `--source snapshot --path <file.json>`, `--source live --target-org <alias>`; the other source flags are in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
# one object, per field
node scripts/sf-model.mjs fls --source snapshot --path org.model.json --object Account \
  [--fields Industry,AnnualRevenue] [--principal "System Administrator"] \
  [--principal-kind profile|permissionSet|permissionSetGroup] [--access any|read|edit|none]

# org-wide audit (also the default when --object is omitted)
node scripts/sf-model.mjs fls --source snapshot --path org.model.json --report \
  [--objects A,B] [--kinds custom] [--principal Sales] [--include-system]
```

A `--fields` name the object does not have is an error, with close matches as hints. An SFDX or Metadata API source holds only the fields that were retrieved, often without the standard ones, so there a name that is not a likely misspelling is left out with a `warnings` entry instead: tell the user the field may still exist in the org.

`--principal` matches a Profile or Permission Set name or label, case-insensitively. An exact name or label wins; only when there is none does a substring match apply. If nothing matches, the result carries a `warnings` entry and lists no field as inaccessible (also with `--access none`): tell the user the name matched nothing instead of reporting that nobody has access. `--access none` finds declared fields with zero matching grants. An offline project's profile or permission set file that grants no field access still matches, so `--access none` lists every declared field for it. A snapshot written before this release does not record such files, so there that principal matches nothing until you take a new snapshot.

An offline project names a standard profile the way a live org does: `Admin.profile-meta.xml` becomes `System Administrator`, `Standard` becomes `Standard User`, `ReadOnly` becomes `Read Only`, and so on. The file name is kept as the grant's `label`, so `--principal Admin` still matches.

## What the answers mean

Per-field `fls.status`:

- `declared`: grants are listed with `read` / `edit` and the file or query each came from.
- `notPermissionable`: FLS does not apply (system fields, required fields). Not a gap.
- `unknown`: no source speaks to it. **Unknown is not "inaccessible".**

Compound sub-fields (such as `Account.BillingStreet`) inherit FLS from their compound parent (`BillingAddress`). The result says so via `inheritedFrom`.

The audit (`--report`) gives declared vs non-permissionable vs unknown counts, readable / editable field counts per principal, fields with 0 grants, edit-without-read anomalies, broadly editable custom fields, and fields with a `securityClassification` or `complianceGroup`. With `--principal` or `--principal-kind`, `inaccessibleFields` means "no grant from the selected principals", not "hidden from everyone", and the report carries a `notes` entry saying so.

Related validation rules (see `sf-model-validate`): SF014 (edit granted without read) and SF015 (custom field hidden from every profile and permission set).

## Limits

- Offline FLS reflects only the Profile and PermissionSet files that were retrieved. A standard field that no retrieved profile mentions is `unknown`, not hidden. Say how many principal files were read.
- A live load stops at 250,000 `FieldPermissions` rows and then reports FLS as Unknown. Re-run with `--objects` to read a subset.
- Object permissions (CRUD), record sharing and field access through Apex are not modelled.
- To build a query that only selects fields a principal can read, use `soql-build --for-principal` (see `sf-soql-workbench`).
