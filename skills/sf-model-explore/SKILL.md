---
name: sf-model-explore
description: Explore a Salesforce data model - list objects, describe an object's fields and picklists, show lookup / master-detail / polymorphic relationships, find fields by name, resolve a key prefix or Record ID, and draw a Mermaid ER diagram. Use for questions like "what objects/fields exist", "what points at Account", "draw the ERD for Project", "what object is 001...".
---

# Explore a Salesforce data model

Source flags (`--source demo|sfdx|snapshot|live`, `--path`, `--target-org`) are explained in `sf-model-load`. Prefer `--source snapshot` for live orgs. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
node scripts/sf-model.mjs <command> --source sfdx --path ./project [flags]
```

## Commands

| Question | Command |
| --- | --- |
| Which objects exist? | `objects [--search text] [--kinds custom,standard,customSetting,customMetadata,platformEvent,externalObject,bigObject,system] [--namespace ns] [--internal-sharing Private,Read] [--layer L] [--tag T] [--include-stubs] [--limit 100] [--offset 0]` |
| Fields, picklists, sharing, FLS summary of one object | `describe --object Account [--fields all\|relationships\|custom\|none] [--field-search text] [--no-picklists] [--include-fls-grants]` |
| Parents and children of an object | `relationships --object Project__c [--direction both\|outgoing\|incoming] [--kinds masterDetail,lookup,hierarchy,externalLookup,indirectLookup] [--hide-audit] [--limit 200]` |
| Where is a field? | `find-fields --query budget [--limit 50]` |
| What object is this prefix or ID? | `key-prefix --prefix 001` or `--prefix 001000000000001AAA` (3-char prefix or 15/18-char ID). Needs a live load or a snapshot of one: SFDX metadata has no key prefixes, so an offline source returns no matches and a `warnings` entry saying why |
| Draw the neighbourhood | `diagram --objects Project__c,Invoice__c [--depth 1] [--max-objects 40] [--fields none\|keys\|all] [--kinds ...] [--include-audit]` (`--layer` / `--tag` also seed it) |

Output is JSON, except `diagram`, which prints a fenced Mermaid `erDiagram`. Put it in your answer as-is so the host renders it.

## Reading the output

- `describe` shows relationships on fields as `referenceTo` + `relationshipKind` (`lookup`, `masterDetail`, `hierarchy`, ...). A polymorphic field (for example `Task.WhatId`) appears once per target in `relationships`.
- In `relationships`, `child` holds the field, `parent` is what it points to, and `cascadeDelete` says whether deleting the parent deletes the child. Standard-object relationships are reported as `lookup` even where Salesforce cascades. Trust the `cascadeDelete` flag.
- `objects` rows carry `internalSharing` / `externalSharing` and `sharingConflict: true` when sources disagree. Use `sf-model-sharing` for the evidence.
- `stub: true` means the object is known only as a relationship target (its fields were not in the source). `fields: null` on an object without `stub: true` means its describe failed. Read the model `warnings` from `summary`.
- `diagram` is capped (`--max-objects`) and lists what it left out. Mention the omissions rather than implying the picture is complete. Master-detail is a solid line, lookup a dashed one, and box titles show the internal sharing default. With `--source live`, `--objects` also limits what is loaded, so the diagram cannot reach neighbours outside the list: diagram from a snapshot instead.
- For a standalone SVG or a document, use `sf-model-export`. For impact analysis ("what breaks if I delete X"), use `sf-model-dependencies`.
