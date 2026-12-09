---
name: sf-model-dependencies
description: Impact analysis for a Salesforce object - direct and indirect upstream dependencies (what it looks up to), downstream references (what points at it), cascade-delete and sharing-inheritance blast radius, and a topological deployment or data-seeding order for the whole model or a subset. Use for "what breaks if I delete or change X", "in what order do I load/deploy these objects".
---

# Dependencies, blast radius and load order

Sources: `--source sfdx --path <project, folder or zip>`, `--source snapshot --path <file.json>`, `--source live --target-org <alias>`; the other source flags are in `sf-model-load`. `demo` is invented data: never present it as the user's org.

Run the bundled script by its full path from the user's project directory, not from this skill's folder: `node <this skill's directory>/scripts/sf-model.mjs <command> ...`. The examples shorten that path to `scripts/sf-model.mjs`. Relative `--path`, `--output` and `--save` values resolve against the current directory, so snapshots and exports stay in the user's project.

```bash
# impact of one object
node scripts/sf-model.mjs dependencies --source snapshot --path org.model.json --object Account \
  [--max-depth 5] [--no-indirect] [--hide-audit] [--kinds masterDetail,lookup]

# deployment / seeding order across the model (also the default without --object)
node scripts/sf-model.mjs dependencies --source snapshot --path org.model.json --topo \
  [--objects A,B,C] [--kinds masterDetail,lookup] [--hide-audit]
```

## Reading the result

- **`dependencies.direct` / `.indirect`** (upstream): objects this one looks up to, directly and then indirectly (up to `--max-depth`, default 5). They must exist and be loaded before this object.
- **`references.direct` / `.indirect`** (downstream): objects whose fields point at this one. Changing or deleting it affects them.
- **`impact`**: `cascadeDeleteTargets` (children deleted when a parent is deleted) and `sharingControlledChildren` (objects whose sharing is `ControlledByParent`, so changing this object's sharing changes theirs).
- **Topological order** (`levels`): Kahn levels, where the first level has no dependencies. Load or deploy level by level. Members of a reference cycle share one level and are listed in `cycles`. Tell the user which cycles exist and that one lookup in each has to be loaded in a second pass.

## Tips

- Use `--hide-audit` to drop `OwnerId`, `CreatedById` and `LastModifiedById` edges. Otherwise `User` appears to be everything's parent.
- Polymorphic lookups appear once per target.
- Standard-object relationships are reported as `lookup` even where Salesforce cascades deletes. The `cascadeDelete` flag is the source of truth.
- To show the picture, follow up with `diagram` (`sf-model-explore`) or `export-svg` (`sf-model-export`).
