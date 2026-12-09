---
name: sf-model-diff
description: Compare two Salesforce data models (SFDX project vs live org, snapshot vs current org, before vs after a deployment) and report object, field, relationship, org-wide sharing and field-level-security drift with breaking-change, data-loss and security-widening risks. Supports partial diffs by object, kind or namespace. Use for "what changed between X and Y", "is this deployment safe", "drift between sandbox and prod".
---

# Diff two Salesforce data models

`diff` names both sides explicitly, so it takes **no** `--source` / `--path`. Source types are the same as in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
node scripts/sf-model.mjs diff \
  --base-source sfdx --base-path ./project \
  --target-source snapshot --target-path prod.model.json \
  [--format json|markdown] [--output diff.md]
```

Base side: `--base-source`, `--base-path`, `--base-org`. Target side: `--target-source`, `--target-path`, `--target-org`. At least one side must be named: with neither, the command would compare the demo model with itself and refuses. A side with no `--*-source` is the demo (a note on stderr says so), and a `--*-path` or `--*-org` given without its `--*-source` is an error, never a silent demo side.

A live side needs `--target-source live --target-org <alias>` (or `--base-source live --base-org <alias>`), or the environment credentials (`SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`, or `SF_TARGET_ORG`):

```bash
node scripts/sf-model.mjs diff \
  --base-source sfdx --base-path ./project \
  --target-source live --target-org prod --objects Account,Project__c --format markdown
```

Filters (partial diff): `--objects A,B`, `--kinds custom,standard,...`, `--namespace ns` (`""` for unmanaged), `--include-stubs`, `--include-system`, `--ignore-audit` (OwnerId, CreatedById, ...), `--ignore-meta` (ignore label and description changes), `--no-sharing` (skip OWD), `--no-fls` (skip FLS comparison; also skips FLS when loading live sides).

## Reading the result

Use `--format markdown` for a human summary and the default JSON when you need to post-process.

- Added and removed objects, fields and relationships, with changed attributes (type, length, required, picklist values, relationship kind, cascade delete, ...).
- Sharing: OWD changes. A move toward wider access is flagged.
- FLS: grants added or removed, and escalations.
- `risks[]` has a `severity` (`high`, `medium`, `low`) and a `kind`: `breaking` (removed objects and fields, new required fields, changed relationships, removed picklist values), `data_loss` (type changes, length or precision shrinking) and `security` (OWD or FLS widening). Present high-severity risks first.
- `notComparable` lists objects it could not compare (a stub or failed describe on one side). They are **not** reported as removed, so do not describe them that way.
- `fieldsNotCompared` lists, per object, standard and system fields (`Id`, `OwnerId`, `CreatedDate`, a standard object's `Name`, standard fields that were not retrieved, ...) that only one side has because the other side is an offline project, which never states them. They are not reported as added or removed.

## Tips

- A size (`length`, `precision`, `scale`) that only one side states is not reported as a change: metadata XML omits sizes that describe always returns. Picklist values are compared only when both sides list them.
- Objects are matched case-insensitively; field API names are matched exactly.
- Offline project vs live org: standard fields the project does not state go to `fieldsNotCompared`, and FLS is compared only for the profiles and permission sets the project has files for. Between two offline projects (a branch against main) every profile and permission set is compared, so a file only one side has shows up as grants added or removed. A retrieved standard profile is matched by its org name (`Admin.profile-meta.xml` is `System Administrator`). A label or description that only one of the two sides states is not reported as a change. Say that the comparison is only as complete as the project.
- Snapshot the live org first (`sf-model-load`) so repeated diffs do not re-read it.
