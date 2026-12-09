import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

it('runs a standalone skill through an installed link from the user project', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'sf-skills-install-'));
  try {
    const skill = path.join(temp, 'copied skill');
    const installed = path.join(temp, 'sf-model-load');
    const project = path.join(temp, 'sample project');
    await cp(path.join(root, 'skills/sf-model-load'), skill, { recursive: true });
    await cp(path.join(root, 'examples/sfdx-project'), project, { recursive: true });
    await symlink(skill, installed, process.platform === 'win32' ? 'junction' : 'dir');

    const bundle = path.join(installed, 'scripts/sf-model.mjs');
    for (const source of ['demo', 'sfdx']) {
      const args = [bundle, 'summary', '--source', source];
      if (source === 'sfdx') args.push('--path', '.');
      const { stdout } = await exec(process.execPath, args, { cwd: project });
      const summary = JSON.parse(stdout);
      assert.equal(summary.source.type, source);
      assert.ok(summary.objects > 0 && summary.fields > 0);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
