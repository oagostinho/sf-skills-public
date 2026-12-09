---
name: sf-model-load
description: Load a Salesforce data model from a demo org, an SFDX project / Metadata API folder / zip, a saved JSON snapshot, or a live org (read-only), and save it as a snapshot for fast reuse. Use first whenever a task needs Salesforce objects, fields, relationships, sharing defaults or FLS, or when the user says "load / snapshot / reverse-engineer my org or sfdx project".
---

# Load a Salesforce data model

Every `sf-model-*` skill reads one **source** and runs a command over it. The CLI keeps no session, so each call loads its source again. A live org is slow to load, so snapshot it once and reuse the file.

Run the bundled CLI by its full path from the user's project directory, not from this skill's folder (Node 24+, no `npm install`):

```bash
node <this skill's directory>/scripts/sf-model.mjs <command> [flags]
```

The examples below shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

## Sources

| `--source` | Flags | Needs an org |
| --- | --- | --- |
| `demo` | none; an invented org, good for trying commands | no |
| `sfdx` | `--path` to an SFDX project, Metadata API folder, `objects` folder, or zip | no |
| `snapshot` | `--path` to a JSON file written by `snapshot` | no |
| `live` | `--target-org <sf CLI alias>`, or env `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`, or env `SF_TARGET_ORG` | yes |

Always pass `--source`. Without it the CLI loads `demo` and prints a note on stderr, and it refuses `--path` or `--target-org` given without `--source` (exit 1, naming the `--source` value to add).

Other source flags: `--objects A,B` (live: read only these objects), `--include-system` (live and demo: Share/History/Feed/ChangeEvent objects), `--no-fls` (live and demo: skip FieldPermissions), `--api-version 62.0` (live), `--label "name"`. A flag the chosen source or command does not read is an error that lists the flags it takes.

With `--source live`, `--objects` limits what is loaded, so `diagram`, `export-svg` and `dependencies --object` cannot follow relationships to objects outside the list (the CLI prints a note). To see those, snapshot the org and run them on the snapshot.

Supply at least one object name when using a live `--objects` filter. If using environment credentials, set both `SF_INSTANCE_URL` and `SF_ACCESS_TOKEN` together.

## Workflow

1. Look at what a source contains:
   ```bash
   node scripts/sf-model.mjs summary --source sfdx --path ./my-sfdx-project
   ```
   Report the counts and read `warnings` (failed describes, partial FLS, and so on) aloud to the user.
2. For a live org, save a snapshot once, then use `--source snapshot --path org.model.json` for every later command:
   ```bash
   node scripts/sf-model.mjs snapshot --source live --target-org my-alias --output org.model.json
   ```
   On a large org (hundreds of objects) pass `--objects Account,Contact,Project__c` to limit the load.
3. Hand over to the other skills: `sf-model-explore`, `sf-model-sharing`, `sf-model-fls`, `sf-model-validate`, `sf-model-diff`, `sf-model-dependencies`, `sf-model-annotate`, `sf-model-export`, `sf-soql-workbench`.

## Rules

- **Credentials are never flags.** A live load uses a Salesforce CLI login (`sf org login web`, then `--target-org alias`) or the two environment variables `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`. With none of these, the Salesforce CLI org named in `SF_TARGET_ORG` is used. The token is held in memory only. It is not written to disk or into snapshots, and the CLI never prints it. The instance URL must be an https Salesforce host, otherwise nothing is sent.
- **Read-only.** The live loader sends GET requests, plus Composite API calls whose subrequests are all GETs. It cannot create, update or delete anything. A live user needs API access and "View Setup and Configuration" (Tooling API).
- Snapshots (`*.model.json`) contain org metadata (schema, sharing, FLS), not records and not credentials. Do not commit them to a public repo.
- Offline projects hold only the fields retrieved as metadata, so standard fields such as `Task.WhoId` can be absent. Say so when an answer depends on one.
- A live load stops reading `FieldPermissions` at 250,000 rows and reports FLS as Unknown. Pass `--objects` to read FLS for a subset.
- `demo` is invented data. Never present it as the user's org.
