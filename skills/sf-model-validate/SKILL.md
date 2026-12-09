---
name: sf-model-validate
description: Validate a Salesforce data model against schema limits and consistency rules (SF001-SF015 - master-detail depth and cycles, cascade-delete cycles, Controlled by Parent integrity, sharing conflicts, unresolved targets, duplicate child relationship names, permissive OWD, FLS anomalies, missing documentation), and gate CI on the result. Use for "lint / check / audit my Salesforce data model".
---

# Validate a Salesforce data model

Sources: `--source sfdx --path <project, folder or zip>`, `--source snapshot --path <file.json>`, `--source live --target-org <alias>`; the other source flags are in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
node scripts/sf-model.mjs validate --source sfdx --path ./project \
  [--min-severity error|warning|info] [--fail-on error|warning|info|never] \
  [--rules SF001,SF005] [--objects A,B] [--include-system] [--output report.json]
```

Output is JSON: `{ valid, objectsChecked, summary: { errors, warnings, infos, total }, issues[] }`, each issue with `rule`, `severity`, `object`, optional `field`, `message`, and a `recommendation`.

## Exit codes (for CI)

- `0`: nothing at or above `--fail-on` (default `error`).
- `2`: the model has issues at or above `--fail-on`. The gate counts **every** issue, whatever `--min-severity` hid from the printed report.
- `1`: bad usage, or the source could not be loaded or holds nothing to check. Unknown flags, flags `validate` does not use (such as `--format`), invalid values and `--path` without `--source` are errors, never silently ignored. A source with no object metadata (for example a `--path` that points at the wrong folder) fails with "Nothing to validate" instead of passing.

## Rules

| Rule | Checks |
| --- | --- |
| SF001 | Self-referencing master-detail |
| SF002 | More than 2 master-detail fields on one object |
| SF003 | Master-detail depth greater than 3 |
| SF004 | Master-detail / cascade-delete cycles |
| SF005 | `ControlledByParent` without a known parent, or with a stub parent |
| SF006 | Conflicting sharing evidence |
| SF007 | Unresolved relationship targets (stubs) |
| SF008 | Incomplete describe, or unknown internal sharing on shared object kinds |
| SF009 | Duplicate `childRelationshipName` on one parent |
| SF010 | Permissive OWD on custom objects or on the external axis |
| SF011 | External OWD not stated |
| SF012 | Undocumented custom object or fields |
| SF013 | Required custom lookup without cascade delete |
| SF014 | FLS edit granted without read |
| SF015 | Custom field with no FLS grant anywhere |

## How to report

Group by severity, then by object. Quote the rule id and the recommendation. Separate real problems (errors) from housekeeping (SF012, info). Many SF007 / SF008 hits on an offline project usually mean the project did not retrieve the related objects, so say that instead of calling the model broken. FLS rules (SF014, SF015) need FLS data, so on an offline project they reflect only the retrieved profile and permission-set files.
