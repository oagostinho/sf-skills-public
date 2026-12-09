# Contributing

Bug reports, fixes and new checks are welcome. For anything larger than a small fix, open an issue first so the approach can be agreed before you write the code.

## Setup

You need Node.js 24 or newer. The TypeScript source in `runtime/src` runs directly on Node, with no compile step.

```bash
npm install
npm test
npm run typecheck
npm run cli -- help
```

## Making a change

1. Change the source under `runtime/src` and add or update a test under `runtime/test`. Tests must not call a real org: pass a fake `fetch`, as the existing tests do.
2. Run `npm run build`. This bundles the CLI into every `skills/*/scripts/sf-model.mjs` and writes `LICENSE` and `THIRD_PARTY_NOTICES.md` (the licenses of the bundled packages) next to each `SKILL.md`. Commit the regenerated files with your change. Do not edit them by hand. The same applies after a dependency update, including a Dependabot pull request: its CI fails until the bundles are rebuilt on its branch.
3. Run `npm test`, `npm run typecheck` and `npm run check:skills`. CI runs the same three and fails when a committed generated file is stale.
4. If a command, flag or output field changed, update the `SKILL.md` that documents it and the README.

To add a skill, create `skills/<name>/SKILL.md` with `name` and `description` front matter, then run `npm run build`.

## Rules the project keeps

- **Read-only against Salesforce.** No change may add a request that creates, updates or deletes org data or metadata.
- **Credentials are never command-line flags**, are never written to a snapshot and are never printed.
- **Unknown stays Unknown.** A sharing default or FLS value that no source states is reported as unknown. It is not inferred or copied from another value.
- Never commit real org data: no snapshots (`*.model.json`), org ids, usernames or record data. Use the demo source or invented fixtures.

## Pull requests

Keep a pull request to one topic, describe what changed and why, and say how you tested it. By contributing you agree that your contribution is licensed under the [MIT License](LICENSE). Everyone taking part in the project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Maintainer release checklist

- A Dependabot pull request that bumps `esbuild` (or a bundled dependency) fails the "Committed skill bundles match the source" step, because the bundles are committed. Check out its branch, run `npm ci && npm run build`, commit the rebuilt `skills/*/scripts/sf-model.mjs` (and notice files) to the same branch, and push.

- Enable GitHub private vulnerability reporting when publishing the repository so that the reporting instructions in `SECURITY.md` and the Code of Conduct work.
