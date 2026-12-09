# Changelog

## 0.1.1 (unreleased)

- The bundled CLI now runs on Node 24.0 and 24.1, including when its skill directory is symlinked. Previously it could exit successfully with empty output.
- An explicit live object filter requires at least one name. Field-permission queries stay within that selection even above 150 objects. The 250,000-row limit also applies to the last page and across object groups.
- Empty org aliases and principal filters report an error. When using environment credentials, an incomplete token pair reports an error before the CLI can fall back to a default org.
- Live requests stop at HTTP redirects and follow pagination only to query results in the active API version.
- The SOQL builder recognizes an exact offline profile or permission set whose file grants nothing, including when a similarly named principal has grants.
- Annotation reports and saved snapshots must use separate files. In-place snapshot updates with `--path` and `--save` are still supported.
- Reports reject an output path that would overwrite their input snapshot or archive. New snapshots and single-file reports use owner-only permissions on POSIX systems. Salesforce error messages redact the active token and omit unstructured error bodies.
- Updated Codex installation instructions and included a sales diagram that readers can regenerate from the bundled demo.
- The project MIT notice credits sf-skills contributors. Public files use project-level reporting instructions. The bundle includes the verified upstream license for a dependency whose npm package omits its license file.

## 0.1.0 (2026-12-07)

Initial release.

- Ten agent skills over one bundled, dependency-free CLI (`sf-model.mjs`, Node 24+): load, explore, sharing, FLS, validate, diff, dependencies, annotate, export and a read-only SOQL workbench.
- Sources: a demo org, an SFDX project / Metadata API folder / zip, a saved snapshot, or a live org.

Fixed before release:

- A snapshot is checked more strictly when loaded (object kinds, sharing levels, relationship kinds, sizes, FLS grants), and exports no longer write unchecked values into SQL, XML, Markdown or Mermaid.
- The live loader refuses a pagination path outside `/services/data/`, falls back to `/composite/batch` for a single object too, and reports a non-JSON reply clearly.
- The zip size limit counts the bytes actually copied, not only the size an entry declares.
- `diff` reports picklist value changes and precision shrinking, pairs objects case-insensitively, and no longer reports a size that only one side states.
- `fls --principal` prefers an exact name, and warns when the name matches nothing instead of listing every field as inaccessible.
- `soql-build --for-principal` applies FLS to parent traversals and child subqueries.
- SF009 also checks parents that are only stubs.
- `sfdx-xml` writes a short describe `textarea` as `TextArea`, and a `length` only for types that take one.
- `rest-get` only reaches an allowlist of read resources, checked after percent-decoding and in any letter case. Before, any GET under `/services/data/` went out, including `tooling/executeAnonymous` (which runs Apex, DML included) and `tooling/runTests*`.
- `soql-run`, `sosl-run` and `rest-get` refuse `FOR VIEW`, `FOR REFERENCE`, `FOR UPDATE`, `UPDATE TRACKING` and `UPDATE VIEWSTAT`, which record views, lock records or write Knowledge statistics. `rest-get` applies the same semicolon and control-character checks as `soql-run` and `sosl-run` to a SOQL `q` or `explain` and a SOSL `q`, and does not read `q` on `search/suggestions` and the other `search/...` subresources as SOSL, since there it is plain search text.
- `soql-build --where`/`--order-by` and `soql-run` accept a semicolon inside a quoted string.
- `soql-build --for-principal` on a model without FLS data says nothing was filtered, instead of claiming every field was excluded.
- `rest-get` no longer makes a version-discovery request, and refuses `--api-version` (the version is in `--rest-path`) instead of ignoring it.
- `export-schema --format sfdx-xml --output <dir>/` writes one file per object and field into a new or empty directory, which loads back with `--source sfdx`. Before, it always wrote one file of concatenated XML documents that neither loaded nor deployed.
- Every `SKILL.md` tells the agent to run the bundled script by its full path from the user's project directory. Before, it said to run from the skill folder, so relative `--path`, `--output` and `--save` resolved inside the skill folder (inside the clone when symlinked): snapshots written by one skill were not found by another, and exports landed in the clone.
- Every skill folder now carries `LICENSE` and `THIRD_PARTY_NOTICES.md`, with the license texts of the packages compiled into `scripts/sf-model.mjs` (fast-xml-parser, fflate and their helper packages). `npm run check:skills` checks them too.
- A Windows checkout gets LF line endings, so `npm run check:skills` no longer reports every bundle as out of date and `SKILL.md` front matter no longer starts with `---\r\n`.
- `package.json` no longer declares a `sf-model` bin pointing at a TypeScript file, which Node refuses to run from `node_modules`.
- The Cursor project-skills steps in INSTALLATION.md copy the skills into your own project. Before, they created absolute symlinks inside the sf-skills clone. The agent install prompt can be run again: it leaves skills that are already linked to the clone in place.
- Offline metadata: a custom object's `<nameField>` becomes its `Name` field, and a retrieved standard profile is named as the org names it (`Admin` is `System Administrator`, `Standard` is `Standard User`, ...), with the file name kept as its label.
- `diff` against an SFDX project no longer reports `Id`, `Name`, `OwnerId`, the audit fields or unretrieved standard fields as removed (they are listed under `fieldsNotCompared`), compares FLS against a live org or the demo only for the profiles and permission sets the project has files for (between two projects, a profile or permission set file only one side has is reported as grants added or removed), and ignores a label or description that only one kind of source states.
- A `<referenceTo>` in another case than the object's folder resolves to that object instead of a duplicate stub.
- A zip entry that inflates past the size it declares, or past 400 MB in all, is stopped as it is read instead of being decoded to the end. Each entry counts at least its compressed size, so entries that share bytes are not decoded without limit.
- `fls --access none` with a `--principal` that matches nothing lists no field, while a profile or permission set file that grants nothing still matches and lists every declared field. `fls --report` with `--principal` or `--principal-kind` adds a note that `inaccessibleFields` is relative to the filter.
- A reloaded snapshot keeps its original source type and location, so `annotate --save` no longer replaces them with a local file path. A snapshot that an earlier build saved with type `snapshot` gets its origin back from its content, and one of an offline project gets the org names of its standard profiles, so it diffs against a current load without false changes.
- Demo org: a custom field on a standard object has a `__r` related-list name (no more false SF009 on `User`), and the summary no longer claims API calls or names a non-existent `includeSystem` flag.
- `--target-org` on Windows runs `sf.cmd` through `cmd.exe`, with the alias limited to characters `cmd.exe` gives no meaning to. Before, Node could not start `sf.cmd` and the error said the Salesforce CLI was not installed. Not yet tested on Windows.
- `--path`, `--target-org` or `--api-version` without `--source` is an error that names the `--source` value to add, and so is a `diff` side's `--*-path` / `--*-org` without its `--*-source`. Before, the CLI loaded the invented demo org and ignored them, so `snapshot --target-org my-org` wrote a demo snapshot and `validate --path force-app` checked the demo and passed. With no source flags at all, the demo is still loaded, with a note on stderr.
- A flag the command does not use (`dependencies --depth`, `validate --format`), that the chosen source does not read (`--path` with `--source demo`), or that the chosen mode does not read (`fls --report --fields`, `export-schema --format dbml --schema`) is an error listing the command's flags, and so is `soql-build --fields` together with `--field-mode`. A repeated flag, a value flag followed by another flag, and `-x` style flags are reported clearly. `fls --fields` fails on a field the object does not have, with close matches as hints. On an SFDX or Metadata API source, which holds only the retrieved fields, it fails only on a likely misspelling; another missing name is left out with a `warnings` entry saying that standard fields are often not retrieved.
- Every request sends `Sforce-Mru: updateMru=false`. Before, reading a record with `rest-get` (sObject Rows) added it to the user's Recent Items and set its `LastViewedDate`.
- `sfdx-xml` writes the elements of each object and field file in the order the Metadata API schema requires (alphabetical, `fullName` first), so a deploy no longer fails with "Element … invalid at this location".
- Arguments are checked before the model is loaded, so a missing `--output`, `--object` or `--save`, an `--output` or `--save` whose folder does not exist, a non-empty `export-schema --format sfdx-xml` output folder, a bad `--color`, or an unknown command, fails without reading a live org first. `soql-run` and `sosl-run` check the query (SELECT or FIND, semicolons, clauses that write) before the Salesforce CLI is asked for credentials.
- Enum values are matched without regard to case (`--rules sf001`, `--internal-sharing private`).
- `diff` error messages name the side's flag (`--base-path`, `--base-org`) instead of `--path` / `--target-org`.
- `validate` on a source with no object metadata exits 1 with "Nothing to validate" instead of reporting `valid: true` with 0 objects checked.
- `key-prefix` on a source without key prefixes (SFDX metadata) adds a warning saying why nothing matched.
- `diagram`, `export-svg` and `dependencies --object` print a note when `--source live --objects` limits the load, since neighbours outside the list are not loaded. So does `annotate --save`, whose snapshot then holds only those objects.
- The `No Salesforce credentials` error, the README, `sf-model-load` and `sf-soql-workbench` mention `SF_TARGET_ORG`, which the CLI already used after `--target-org` and `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`.
