**What changed and why**

**How you tested it**

**Checklist**

- [ ] A test under `runtime/test` covers the change. Tests use a fake `fetch` and never call a real org.
- [ ] `npm test`, `npm run typecheck` and `npm run check:skills` pass.
- [ ] After changing `runtime/src` or a dependency, I ran `npm run build` and committed the regenerated `skills/*` files.
- [ ] If a command, flag or output field changed, the `SKILL.md` that documents it and the README are updated.
- [ ] User-visible changes have a line in `CHANGELOG.md`.
- [ ] No real org data: no snapshots (`*.model.json`), org ids, usernames, tokens or record data.
