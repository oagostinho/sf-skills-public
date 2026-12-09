# Installation

`sf-skills` is a set of agent skills. Each folder under `skills/` is self-contained: a `SKILL.md`, `scripts/sf-model.mjs`, and the `LICENSE` and `THIRD_PARTY_NOTICES.md` that go with the bundled code. Using the skills does not require `npm install`. The bundled CLI needs **Node.js 24 or newer**.

```bash
node --version   # v24 or newer
```

Extract the release ZIP or clone the URL from the repository's **Code** menu. Run the commands below from the top-level folder containing `skills/`. Keep that folder on your machine if you install by symlink.

Then copy or symlink the skill folders into the agent that should load them. Install `sf-model-load` with any other skill you use. The other skills point to it for source flags.

## Let your agent install it

If your agent can run shell commands, open the extracted folder in the agent or give it the repository's clone URL. Then paste this prompt.

```text
Install sf-skills from the release folder or repository URL I provided and check that the skills work.

1. Check that `node --version` is 24 or newer. If it is not, stop and tell me.
2. Use the extracted folder if supplied. For a repository URL, clone into a folder that
   will stay on this machine (for example ~/sf-skills). If that URL is already cloned,
   update its clean checkout with `git pull --ff-only`. Locate skills/sf-model-load/SKILL.md.
3. Symlink every folder under its `skills/` directory into your own personal skills directory:
   Claude Code ~/.claude/skills, Cursor ~/.cursor/skills, Codex ~/.agents/skills,
   Gemini CLI ~/.gemini/skills. If you are a different agent, use the directory your own
   documentation names. If you have no skills directory, skip this step and read the
   SKILL.md files from the release folder when I ask a Salesforce data-model question.
   If an entry with the same name already links into this installation, leave it in place.
   Do not overwrite a real folder or a
   link that points somewhere else; tell me instead.
4. Verify: run `node skills/sf-model-load/scripts/sf-model.mjs summary --source demo`
   from the release folder and show me the object and field counts.
5. Tell me which skills you installed and where, and whether I need to restart you to load them.

Rules: do not run `npm install` (the skills need none), do not ask me for a Salesforce
access token, and do not connect to any Salesforce org during the install.
```

Your agent needs shell access to the extracted files and Node.js to run these skills. Consult its documentation if it uses a different skills directory.

Once installed, try a first request:

```text
Load the demo Salesforce model, explain the sharing default of Contact with its evidence, and draw the ER diagram around Project__c.
```

## Cursor

Personal skills (available in every project):

```bash
mkdir -p ~/.cursor/skills
ln -s "$PWD"/skills/* ~/.cursor/skills/
```

Project skills (committed to your own project, so everyone who works on it gets them). Copy the folders, because a symlink into your clone does not work on anyone else's machine:

```bash
mkdir -p /path/to/your-project/.cursor/skills
cp -R skills/* /path/to/your-project/.cursor/skills/
```

Then commit `.cursor/skills` in your project. To update the copies later, run `git pull` here and the `cp -R` command again.

Restart Cursor, or start a new agent chat, so it picks up the new folders.

## Claude Code

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD"/skills/* ~/.claude/skills/
```

## Codex

```bash
mkdir -p ~/.agents/skills
ln -s "$PWD"/skills/* ~/.agents/skills/
```

Check the skills list in Codex for `sf-model-load`. If it does not appear, restart Codex. [Codex skill locations](https://developers.openai.com/codex/skills)

## Windows

You can also install by copying folders in File Explorer. For example, for Codex, create `.agents\skills` under your user profile. Copy the ten folders inside the extracted project's `skills` directory into it, so that `sf-model-load\SKILL.md` sits one directory below `.agents\skills`. The verification commands below run in PowerShell from the extracted project.

## Updating

A symlinked install updates with `git pull` in the clone; the links stay valid. Running the `ln -s` command again only reports `File exists` for each skill that is already linked. Copied folders have to be copied again.

## Other agents

Point the agent at the `skills/` directory, or copy the folders you want into wherever that agent reads `SKILL.md` files. Keep each skill's `scripts/sf-model.mjs` next to its `SKILL.md`.

## Check the install

From the repository root:

```bash
node skills/sf-model-load/scripts/sf-model.mjs summary --source demo
node skills/sf-model-load/scripts/sf-model.mjs help
```

Then ask the agent, for example: "Load the demo Salesforce model and explain the sharing default of Contact."

## Live orgs

Offline sources (the demo, an SFDX project, a Metadata API folder, a zip, or a saved snapshot) need no Salesforce login.

For a live org, install the [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli) and log in:

```bash
sf org login web --alias my-org
```

Always pass `--source live` for a live model. Name the org with `--target-org my-org`, or set `SF_INSTANCE_URL` and `SF_ACCESS_TOKEN` in the environment. Set both variables together. With neither, the org named in `SF_TARGET_ORG` is used. Do not pass credentials as command-line arguments. The CLI holds them in memory only, does not write them into snapshots, and does not print them. The instance URL must be an https Salesforce host.

On Windows the Salesforce CLI is `sf.cmd`, which runs through `cmd.exe`, so there an alias may only use letters, digits and `. _ @ + -`. This path has not been tested on Windows; if it fails, set the two environment variables instead.

The user needs API access and "View Setup and Configuration" (Tooling API). A live load fetches describes 25 at a time. On a large org, pass `--objects` to limit the load, then save a snapshot so later questions do not need org access:

```bash
node skills/sf-model-load/scripts/sf-model.mjs snapshot \
  --source live --target-org my-org --output org.model.json
```

## Development

The TypeScript source in `runtime/src` runs directly on Node 24. Install dependencies only when you are changing or testing the runtime:

```bash
npm install
npm test                  # runtime/test
npm run typecheck
npm run cli -- help       # TypeScript CLI, without the skill bundle
npm run build             # rebuild skills/*/scripts/sf-model.mjs, LICENSE, THIRD_PARTY_NOTICES.md
npm run check:skills      # fail if a committed generated file is stale
```

After changing anything under `runtime/src` or a dependency, run `npm run build` and commit the regenerated files under `skills/`. To add a skill, create `skills/<name>/SKILL.md` and run `npm run build`.
