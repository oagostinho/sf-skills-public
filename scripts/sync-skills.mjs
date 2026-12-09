#!/usr/bin/env node
// Bundles runtime/src/cli/index.ts into one dependency-free ESM file and writes it into every
// skills/<name>/scripts/sf-model.mjs, so each skill folder installs on its own and needs only Node 24+.
// Each skill folder also gets the project LICENSE and a THIRD_PARTY_NOTICES.md with the license of
// every package compiled into the bundle (see scripts/skill-files.mjs).
//
//   node scripts/sync-skills.mjs          build and write
//   node scripts/sync-skills.mjs --check  fail if any committed file differs from a fresh build
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillFiles, listSkills, staleSkillFiles } from './skill-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillsDir = path.join(root, 'skills');
const distFile = path.join(root, 'runtime', 'dist', 'sf-model.mjs');
const check = process.argv.includes('--check');

const files = await buildSkillFiles(root);
const bundle = files.get('scripts/sf-model.mjs');
const skills = await listSkills(skillsDir);
if (skills.length === 0) throw new Error('No skills found under skills/.');

if (check) {
  const stale = await staleSkillFiles(skillsDir, skills, files);
  if (stale.length > 0) {
    const list = stale.map((file) => path.join('skills', file)).join('\n  ');
    console.error(`Out of date (run "npm run build"):\n  ${list}`);
    process.exit(1);
  }
  console.log(`${skills.length} skill folders are up to date (${[...files.keys()].join(', ')}).`);
} else {
  await mkdir(path.dirname(distFile), { recursive: true });
  await writeFile(distFile, bundle);
  for (const name of skills) {
    for (const [file, content] of files) {
      const target = path.join(skillsDir, name, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, file === 'scripts/sf-model.mjs' ? { mode: 0o755 } : {});
    }
  }
  console.log(`Bundled ${(bundle.length / 1024).toFixed(0)} KiB and wrote ${files.size} files into each of ${skills.length} skills.`);
}
