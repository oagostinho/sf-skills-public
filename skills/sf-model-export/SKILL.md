---
name: sf-model-export
description: Export a Salesforce data model as a self-contained SVG ER diagram, an HTML or Markdown data dictionary, or forward-engineered schema (PostgreSQL DDL, DBML, SFDX object/field metadata XML). Use for "generate an ERD image", "document my data model", "give me the Postgres / DBML schema of these objects".
---

# Export a Salesforce data model

Sources: `--source sfdx --path <project, folder or zip>`, `--source snapshot --path <file.json>`, `--source live --target-org <alias>`; the other source flags are in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

Pass `--output <file>` to write a file, or omit it to print to stdout. `export-dict` and `export-schema` select objects with `--objects A,B`, `--kinds custom,standard,...`, `--namespace ns`, `--layer L`, `--tag T`, `--include-stubs` and `--include-system`. `export-svg` takes only `--objects`, `--layer` and `--tag`, as the starting objects of the drawing; there `--kinds` means relationship kinds.

## SVG ER diagram

```bash
node scripts/sf-model.mjs export-svg --source snapshot --path org.model.json --objects Project__c,Milestone__c \
  --output erd.svg [--depth 1] [--max-objects 40] [--fields none|keys|all] [--max-fields 18] \
  [--kinds masterDetail,lookup] [--include-audit] [--no-sharing] [--no-legend] [--theme light|dark]
```

Topological layered layout, layer bounding boxes, tag accent colours, OWD badges and crow's-foot connectors. With no `--objects` / `--layer` / `--tag` it starts from the first 20 non-system objects and adds their neighbours (`--depth`, up to `--max-objects`). For an inline diagram in chat, use `diagram` from `sf-model-explore` instead.

## Data dictionary

```bash
node scripts/sf-model.mjs export-dict --source snapshot --path org.model.json --format markdown|html \
  --output dictionary.md [--include-mermaid] [--include-fls-details] [--title "Acme data model"]
```

Objects, fields, relationships, OWD defaults (the Markdown format also lists the evidence), FLS summary (`--include-fls-details` lists every grant), layers, tags and notes. HTML is one self-contained file. `--include-mermaid` embeds an ER diagram in Markdown (at most 40 objects). Picklist values are not listed; use `describe` (`sf-model-explore`) for them.

## Schema

```bash
node scripts/sf-model.mjs export-schema --source snapshot --path org.model.json --format sql|dbml|sfdx-xml \
  --output schema.sql [--schema salesforce]
node scripts/sf-model.mjs export-schema --source snapshot --path org.model.json --format sfdx-xml --output exported-metadata/
```

- `sql`: PostgreSQL DDL. Tables use `IF NOT EXISTS` and foreign keys are dropped then re-added, so it can run twice on the same database. `--schema <name>` (default `salesforce`) names the PostgreSQL schema; it is an error with `dbml` or `sfdx-xml`.
- `dbml`: DBML for dbdiagram.io.
- `sfdx-xml`: SFDX object / field metadata XML. Give `--output` a directory (an existing empty one, or a new path ending in `/`) to get a source-format tree: `objects/<Object>/<Object>.object-meta.xml` and `objects/<Object>/fields/<Field>.field-meta.xml`, which loads back with `--source sfdx`. The directory must be new or empty, so no existing metadata is overwritten; the command prints the number of files written. Do not point it at the project's package directory (`force-app/`): that is not empty, so the command refuses, and the tree has no `main/default/` level. Export into a new folder such as `exported-metadata/` and let the user copy the files they want into the package directory. Without the trailing `/`, a new path such as `--output exported-metadata` gets the one-file preview below instead. An object or field whose name is not a plain API name is not written and is listed under `skipped`. Without a directory, stdout or the `--output` file gets a preview: every file joined into one text, each preceded by a `<!-- file: <path> -->` line, so it is not one valid XML document and does not load or deploy as it is. **Stored custom fields only.** Formula and roll-up summary fields are listed but not written, because the model does not hold their definitions. A custom setting loaded from a live org lacks `customSettingsType` (describe does not say Hierarchy or List), and the file carries a comment saying so. A lookup's delete behaviour is written only when it cascades; `Restrict` and `SetNull` are not in the model. A custom object file has `nameField` (label and Text or AutoNumber type) when the model holds the Name field and its type is known; from a live org, an Auto Number name is not recognised and is left out. It has no `pluralLabel` or `deploymentStatus`, nor an Auto Number's `displayFormat` (the model does not hold them), and carries a comment naming what is missing: add it before deploying a new object. A custom metadata type, platform event or external object file likewise lacks `pluralLabel` and the other elements its type needs, and says so in a comment. Review before deploying.

These exports are read-only generation from the model. Nothing is written to Salesforce or to a database. Tell the user to review generated SQL and XML before using it.
