---
name: sf-model-annotate
description: Organise a Salesforce data model with pgModeler-style Layers (groups of objects), colour-coded Tags and architectural Notes, including auto-grouping by domain, and persist them in a snapshot so objects, diagrams, SVGs, dictionaries and schema exports can be filtered by layer or tag. Use for "group these objects", "tag the PII objects", "add a note to Invoice", "auto-organise the model".
---

# Layers, tags and notes

Annotations live on the model, and the CLI keeps no session. So they are persisted by writing a snapshot: read a snapshot (or any source) and write the result with `--save`. To update a snapshot in place, pass the same file to `--path` and `--save`.

To write the annotation report as well, give `--output` a separate file from the `--save` snapshot.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project. `demo` is invented data: never present it as the user's org.

```bash
SNAP=org.model.json   # created earlier with: snapshot --source ... --output $SNAP (see sf-model-load)

node scripts/sf-model.mjs annotate --source snapshot --path $SNAP --action list

node scripts/sf-model.mjs annotate --source snapshot --path $SNAP --action set-layer \
  --name "Billing" --objects Invoice__c,Invoice_Line__c,billing__Payment__c --color "#2563eb" \
  [--description "..."] [--mode replace|add|remove] --save $SNAP

node scripts/sf-model.mjs annotate --source snapshot --path $SNAP --action set-tag --name PII --objects Contact,Lead --color "#dc2626" --save $SNAP
node scripts/sf-model.mjs annotate --source snapshot --path $SNAP --action add-note --body "Owned by the finance team" --target-object Invoice__c --save $SNAP
node scripts/sf-model.mjs annotate --source snapshot --path $SNAP --action auto-layer --save $SNAP   # add --no-apply to only suggest
```

Actions: `list`, `set-layer`, `delete-layer`, `set-tag`, `delete-tag`, `add-note` (`--body`, optional `--id`, `--title`, `--target-object`, `--layer`), `delete-note` (`--id`), `auto-layer`.

- Every action except `list` (and `auto-layer --no-apply`, which only prints suggestions) requires `--save <file.json>`. Without it the command refuses, so a change is never silently lost. A source that is not a snapshot (for example `--source sfdx`) works too: the saved file becomes a snapshot that carries the annotations.
- `--color` must be `#RRGGBB`. `--mode` controls how `--objects` updates an existing layer or tag (default `replace`).
- `auto-layer` groups objects into Standard Sales, Standard Service & Activity, Identity & Org, Custom Objects, Configuration & Metadata, Events & External, System Objects and one layer per managed-package namespace. Re-running refreshes membership and keeps a description or colour you set.

## Using annotations

Once saved, filter with `--layer <name>` or `--tag <name>` on `objects`, `diagram`, `export-svg`, `export-dict` and `export-schema` (see `sf-model-explore` and `sf-model-export`). The SVG draws layer boxes and tag accent colours.

Snapshots hold org metadata (schema, sharing, FLS) but no credentials. They are written into the user's project, which does not ignore `*.model.json` unless its own .gitignore does. Do not commit them to a public repo; suggest adding `*.model.json` to .gitignore unless the user wants annotations under version control.
