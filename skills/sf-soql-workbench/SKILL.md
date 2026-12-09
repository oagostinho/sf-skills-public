---
name: sf-soql-workbench
description: Read-only Salesforce Workbench-style tools - build FLS-aware SOQL from the data model, run SELECT queries or Query Optimizer plans (explain), run SOSL FIND searches, read org limits and Organization info, and make constrained REST GET calls under /services/data. Use for "write a SOQL for Project with its Account and Milestones", "is this query selective", "how close are we to API limits", "search the org for ...".
---

# SOQL and live-org workbench (read-only)

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

Only `soql-build` works offline against a model, read from a source as in `sf-model-load` (`demo` is invented data: never present it as the user's org). The other four call the org and need `--target-org <sf CLI alias>`, or `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN` in the environment, or `SF_TARGET_ORG` naming a Salesforce CLI alias. Credentials are never flags and are never printed.

## Build SOQL from the model (no org call)

```bash
node scripts/sf-model.mjs soql-build --source snapshot --path org.model.json --object Project__c \
  [--fields A,B | --field-mode keys|all|custom] [--parents Account__c] [--children Milestone__c] \
  [--for-principal "Standard User"] [--where "Status__c = 'Active'"] [--order-by "Name"] [--limit 200]
```

Name the fields with `--fields` or pick them with `--field-mode`, not both. The result has `soql`, `selectedFields`, `excludedByFls`, and `warnings`. `--parents` adds parent traversals (`Account__r.Name`), and `--children` adds child subqueries (`Milestones__r`). `--for-principal` drops fields that profile or permission set cannot read, according to the loaded FLS. That includes a parent or child whose lookup field it cannot read: the traversal or subquery is left out and named in `warnings`. An exact name beats a substring, and ambiguity or no match is reported in `warnings`. Show the user the warnings: a principal name that matches nothing excludes every permissionable field, which usually means a typo (check names with `fls --report` in `sf-model-fls`). When the model has no FLS data, nothing is filtered and a warning says so. `--where` and `--order-by` may contain a semicolon only inside a quoted string.

An offline profile or permission set can have an empty grants file. An exact match on its name or label excludes fields with declared FLS even when a similarly named principal has access.

## Run against a live org (record data comes back)

```bash
node scripts/sf-model.mjs soql-run --target-org my-alias --query "SELECT Id, Name FROM Account LIMIT 10" [--max-rows 200] [--include-deleted] [--api-version 62.0]
node scripts/sf-model.mjs soql-run --target-org my-alias --query "SELECT Id FROM Account WHERE Industry = 'X'" --explain
node scripts/sf-model.mjs sosl-run --target-org my-alias --query "FIND {acme} IN ALL FIELDS RETURNING Account(Name)" [--max-records 200]
node scripts/sf-model.mjs org-inspect --target-org my-alias [--limit-filter DailyApi] [--top-limits 30]
node scripts/sf-model.mjs rest-get --target-org my-alias --rest-path /services/data/v62.0/limits [--max-response-chars 100000]
```

- `--explain` fetches Query Optimizer plans without rows (`leadingOperationType`, `cardinality`, `relativeCost`). `selective` is true when the best plan's `relativeCost` is 1 or less. A `TableScan` best plan adds a recommendation to check performance on high-volume objects, but does not change `selective`.
- `--include-deleted` uses `/queryAll`. `--max-rows` caps rows (default 200, max 2000).
- `org-inspect` reports limit utilisation with an alert at 80% or more, plus Organization metadata.
- `rest-get` is strictly HTTP GET, and only reaches this allowlist of read resources (checked after percent-decoding, in any letter case): `/services/data/` and `/services/data/vNN.N/`; then under a version `sobjects/...` (describes and records), `query` and `queryAll` (with `?q=` or `?explain=`, or a `nextRecordsUrl` locator), `search/...`, `parameterizedSearch`, `limits/...`, `recent`, `ui-api/...`, `tooling/sobjects/...`, `tooling/query` and `tooling/search`. Everything else is refused, including `tooling/executeAnonymous` and `tooling/runTests*`. So are path traversal, `;`, `#`, backslashes, control characters (in the path, and in any parameter name or value except tab and line breaks), double percent-encoding, other hosts, the `_HttpMethod`, `updateTracking`, `updateViewStat` and `updateMru` parameters, and a SOQL `q` or `explain` (query, queryAll; parameter names in any letter case) or SOSL `q` (bare `search`) with a semicolon outside quoted strings or a clause that writes (see Rules). On `search/suggestions` and the other `search/...` subresources `q` is plain search text, not SOSL. The API version comes from the path, so `--api-version` is refused here.

## Rules

- **Read-only.** Only SELECT (SOQL) and FIND (SOSL) are accepted. Clauses that write to the org are refused: `FOR VIEW`, `FOR REFERENCE`, `FOR UPDATE`, `UPDATE TRACKING` and `UPDATE VIEWSTAT` (outside quoted strings and SOSL search terms). DML, anonymous Apex, Apex test runs and any non-GET request are refused. Every request sends `Sforce-Mru: updateMru=false`, so reading a record does not add it to the user's Recent Items. Do not try to work around that.
- Live results contain real records, and the org user's own access applies. Show only what the question needs. Do not paste large result sets or personal data into logs, files or commits unless asked.
- Never ask for, echo or store an access token. If the user has no CLI login, point them to `sf org login web`.
- A SOQL that `soql-build` produces has not been run. Say so, and run it with `soql-run` only when the user wants data.
