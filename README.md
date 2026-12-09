# sf-skills

Agent Skills that reverse-engineer a Salesforce data model: standard and custom objects, fields,
lookup / master-detail / polymorphic relationships, org-wide sharing defaults (OWD, internal and
external) and Field-Level Security. They work in Claude Code, Cursor, Codex and other agents that read
`SKILL.md` folders.

Each skill runs a bundled command-line program. There is no server to start and no network listener.

What it does that most Salesforce ERD tools do not:

- **Every sharing default comes with its evidence**: the raw value and the file or query it was read
  from. When sources disagree, it reports the conflict and why it trusts one side. An external
  default that no source states is `Unknown`; it is never copied from the internal one.
- **Works offline** from an SFDX project, a Metadata API folder, or a zip of either.
- **Read-only against Salesforce.** The workbench sends GET requests only. The live loader sends GETs,
  plus Composite API calls (a POST to `/composite` or `/composite/batch`) whose subrequests are all
  GETs, to fetch describes 25 at a time. `rest-get` only reaches an allowlist of read resources (no
  anonymous Apex or test runs), and SOQL/SOSL clauses that write, such as `FOR VIEW` or
  `UPDATE TRACKING`, are refused. Every request carries `Sforce-Mru: updateMru=false`, so reading a
  record does not add it to the user's Recent Items. Nothing that creates, updates or deletes can be
  expressed.

## Skills

| Skill | Use it to |
| --- | --- |
| [`sf-model-load`](skills/sf-model-load/SKILL.md) | Load a demo, SFDX, snapshot or live source; save snapshots |
| [`sf-model-explore`](skills/sf-model-explore/SKILL.md) | List objects, describe fields, relationships, find fields, key prefixes, Mermaid ER diagrams |
| [`sf-model-sharing`](skills/sf-model-sharing/SKILL.md) | OWD with evidence, conflicts, Controlled by Parent chains |
| [`sf-model-fls`](skills/sf-model-fls/SKILL.md) | Field-Level Security per field and org-wide audits |
| [`sf-model-validate`](skills/sf-model-validate/SKILL.md) | SF001-SF015 checks and CI gating |
| [`sf-model-diff`](skills/sf-model-diff/SKILL.md) | Full or partial schema, sharing and FLS diffs with risk flags |
| [`sf-model-dependencies`](skills/sf-model-dependencies/SKILL.md) | Impact analysis and topological load order |
| [`sf-model-annotate`](skills/sf-model-annotate/SKILL.md) | Layers, tags and notes, saved in snapshots |
| [`sf-model-export`](skills/sf-model-export/SKILL.md) | SVG ERD, HTML/Markdown data dictionary, PostgreSQL / DBML / SFDX XML |
| [`sf-soql-workbench`](skills/sf-soql-workbench/SKILL.md) | FLS-aware SOQL builder; read-only SOQL, SOSL, org limits, REST GET |

## Install

Full steps, including live orgs and development setup, are in [INSTALLATION.md](INSTALLATION.md).

The quickest way is to let your agent do it: [INSTALLATION.md](INSTALLATION.md#let-your-agent-install-it)
has a prompt to paste into Claude Code, Cursor, Codex, Gemini CLI or any agent that can run shell
commands.

Each skill folder is self-contained: `SKILL.md`, `scripts/sf-model.mjs` (a dependency-free bundle),
and the `LICENSE` and `THIRD_PARTY_NOTICES.md` for the bundled code. The only requirement is
**Node 24 or newer**. Extract the release ZIP or clone the URL from the repository's **Code** menu.
Open the folder containing `skills/` and run the commands for your agent.

```bash
# Claude Code
mkdir -p ~/.claude/skills && ln -s "$PWD"/skills/* ~/.claude/skills/
# Cursor
mkdir -p ~/.cursor/skills && ln -s "$PWD"/skills/* ~/.cursor/skills/
# Codex
mkdir -p ~/.agents/skills && ln -s "$PWD"/skills/* ~/.agents/skills/
```

Install `sf-model-load` together with whichever other skills you use: they point to it for source
flags. Then ask, for example: "Load the demo Salesforce model and explain the sharing default of
Contact."

Try the CLI directly:

```bash
node skills/sf-model-load/scripts/sf-model.mjs summary --source demo
node skills/sf-model-load/scripts/sf-model.mjs help
```

The demo summary reports 27 objects and 135 fields. You can run it before installing any skills or logging in to Salesforce.

An SFDX project to try the offline commands on is in [`examples/sfdx-project`](examples/sfdx-project):

```bash
node skills/sf-model-load/scripts/sf-model.mjs summary --source sfdx --path examples/sfdx-project
```

The [example sales diagram](examples/salesforce-sales-erd.md) includes the command that generated it from the demo.

### Live orgs

Log in with the Salesforce CLI (`sf org login web --alias my-org`) and pass `--source live
--target-org my-org`, or set `SF_INSTANCE_URL` and `SF_ACCESS_TOKEN`. With neither, the org named in
`SF_TARGET_ORG` (the Salesforce CLI's default-org variable) is used. Credentials are never command-line
arguments, are held in memory only, are not written to snapshots and are never printed. The instance
URL must be an https Salesforce host. If Salesforce redirects a request, use the current instance URL for your org.
The user needs API access and "View Setup and Configuration"
(for the Tooling API). A live load fetches describes 25 at a time; on a large org pass `--objects` to
limit it. Save a snapshot once so later questions need no org access:

```bash
node skills/sf-model-load/scripts/sf-model.mjs snapshot --source live --target-org my-org --output org.model.json
```

## How the CLI behaves

- There is no session. Every command loads its source, so snapshot a live org once and use
  `--source snapshot`. Annotations persist only when written back with `--save`. Use a separate file
  for the optional `--output` annotation report.
- Give reports a different output file from their input snapshot or archive. New snapshots and single-file
  reports are private to the current user on systems with POSIX permissions.
- `--target-org` and `SF_*` environment variables are the only credential paths. The order is
  `--target-org`, then `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`, then `SF_TARGET_ORG`.
  A partially configured token pair raises an error. A live `--objects` selection needs at least one name.
- Without `--source`, a command loads the invented demo org and says so on stderr. `--path`,
  `--target-org` or `--api-version` without `--source` is an error (in `diff`, the same holds for each side's
  `--base-*` / `--target-*` flags), so your project or org is never swapped for the demo.
- A flag the command does not use, or that the chosen source does not read, is an error that lists
  the flags the command takes. Arguments are checked before anything is loaded, so a typo costs no
  org calls. Values such as `--rules sf001` are matched without regard to case.
- Errors exit with code 1. `validate` also exits with 2 when its gate is met (see
  [`sf-model-validate`](skills/sf-model-validate/SKILL.md)).
- An offline SOQL build matches an exact profile or permission set even when its file grants no field access.

## Where sharing defaults come from

| Source | Used for | Trust when sources disagree |
| --- | --- | --- |
| Object metadata XML (`sharingModel`, `externalSharingModel`) | offline projects | highest |
| `Organization.Default*Access` (Account, Contact, Opportunity, Lead, Case, Campaign, Pricebook2) | live orgs, internal only | middle |
| Tooling `EntityDefinition` (`InternalSharingModel`, `ExternalSharingModel`) | live orgs, all objects | lowest |

## Known limits

- The live loader was tested by hand against a Salesforce Developer Edition org (API v68.0, 1,042
  objects). The automated suite uses a fake `fetch` and never calls an org.
- Offline projects contain only the fields that were retrieved as metadata, so standard fields such
  as `Task.WhoId` are absent there. `diff` lists such fields under `fieldsNotCompared` instead of
  reporting them as removed.
- Offline FLS reflects only the Profile and PermissionSet files in the source. Standard fields that
  no retrieved profile mentions are reported as `unknown`, not as inaccessible.
- A live load stops reading `FieldPermissions` at 250,000 rows and reports FLS as Unknown; pass
  `--objects` to read FLS for a subset.
- `export-schema --format sql` can be run again on the same database: tables use `IF NOT EXISTS` and
  foreign keys are dropped and re-added.
- A custom setting loaded from a live org exports to `sfdx-xml` without `customSettingsType`
  (describe does not say Hierarchy or List); the file carries a comment saying so.
- `export-schema --format sfdx-xml` writes a source-format tree only when `--output` is an existing
  empty directory, or a new path ending in `/`. It refuses a non-empty directory such as a project's
  `force-app/`, so export into a new folder and copy the files in. On stdout or into a file it is a
  preview: every file joined into one text, each preceded by a `<!-- file: <path> -->` line. Custom
  objects lack `pluralLabel` and `deploymentStatus`, which a new object needs, and `nameField` too
  when the model does not know the Name type (an Auto Number name read from a live org), or its
  `displayFormat` for an Auto Number; custom metadata types, platform events and external objects
  lack `pluralLabel` and the other elements their type needs. Each file carries a comment saying what
  is missing.
- `sfdx-xml` writes stored custom fields only. Formula and roll-up summary fields are listed but not
  written, because the model does not hold their definitions.
- `sfdx-xml` writes a lookup's delete behaviour only when it cascades; `Restrict` and `SetNull` are not
  in the model.
- `diff` does not report a `length`, `precision` or `scale` that only one side states (metadata XML
  omits sizes that describe always returns), and compares picklist values only when both sides list them.
- `diff` lists objects it could not compare (a stub or a failed describe on one side) under
  `notComparable` instead of reporting them as removed.
- Standard-object relationships are reported as `lookup` even where Salesforce cascades deletes; the
  `cascadeDelete` flag carries that information.
- Record-level sharing rules, role hierarchy, and profile / permission-set *object* permissions are
  out of scope (org-wide defaults and Field-Level Security are covered).

## Development

The source is TypeScript in `runtime/src`, run directly by Node 24 (no build step for development).
`scripts/sync-skills.mjs` bundles it with esbuild into one file and copies that file into every
`skills/*/scripts/`, with `LICENSE` and `THIRD_PARTY_NOTICES.md` in every skill folder.

```bash
npm install
npm test                  # runtime/test
npm run typecheck
npm run cli -- help       # run the TypeScript CLI directly
npm run build             # rebuild skills/*/scripts/sf-model.mjs, LICENSE, THIRD_PARTY_NOTICES.md
npm run check:skills      # fail if a committed generated file is stale (use in CI)
```

After changing anything under `runtime/src` or a dependency, run `npm run build` and commit the
regenerated files under `skills/`.
To add a skill, create `skills/<name>/SKILL.md` and run `npm run build`.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to propose a change, and [SECURITY.md](SECURITY.md)
for how to report a vulnerability. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

The project code is distributed under the MIT License, with its standard “as is” warranty disclaimer
and limitation of liability. Each skill folder includes a copy and the notices for its bundled
dependencies. See [LICENSE](LICENSE).

This is an independent project. It is not affiliated with, sponsored by or endorsed by Salesforce, Inc.
Salesforce is a trademark of Salesforce, Inc.
