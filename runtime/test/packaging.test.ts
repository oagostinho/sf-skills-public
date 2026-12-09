// Packaging checks: what every skill folder ships (bundle, LICENSE, third-party notices), how its
// SKILL.md tells the agent to run the bundle, and repository files a fresh clone depends on.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Notice {
  name: string;
  version: string;
  license: string;
  note?: string;
  text: string;
}
interface SkillFilesModule {
  bundledPackageDirs(inputs: string[]): string[];
  packageNotice(packageDir: string): Promise<Notice>;
  buildSkillFiles(root: string): Promise<Map<string, string>>;
  staleSkillFiles(skillsDir: string, skills: string[], files: Map<string, string>): Promise<string[]>;
}

// scripts/ is plain JavaScript outside the typechecked tree, so import it by URL.
const skillFilesUrl = pathToFileURL(path.join(ROOT, 'scripts', 'skill-files.mjs')).href;
const skillFiles = (await import(skillFilesUrl)) as SkillFilesModule;

async function skillNames(): Promise<string[]> {
  const entries = await readdir(path.join(ROOT, 'skills'), { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sf-skills-packaging-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('generated skill folder files', () => {
  it('ships the project LICENSE and a notice for every package compiled into the bundle', async () => {
    const files = await skillFiles.buildSkillFiles(ROOT);
    assert.deepEqual([...files.keys()].sort(), ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'scripts/sf-model.mjs']);
    assert.equal(files.get('LICENSE'), (await readFile(path.join(ROOT, 'LICENSE'), 'utf8')).replace(/\r\n/g, '\n'));

    const bundle = files.get('scripts/sf-model.mjs') ?? '';
    const notices = files.get('THIRD_PARTY_NOTICES.md') ?? '';
    assert.match(bundle.split('\n')[2] ?? '', /see LICENSE and THIRD_PARTY_NOTICES\.md/);

    // esbuild marks the code of each bundled module with a `// node_modules/<pkg>/...` comment.
    const bundled = new Set([...bundle.matchAll(/^\/\/ node_modules\/((?:@[^/\n]+\/)?[^/\n]+)\//gm)].map((m) => m[1] ?? ''));
    assert.ok(bundled.has('fast-xml-parser') && bundled.has('fflate'), `bundled packages: ${[...bundled].join(', ')}`);
    for (const name of bundled) {
      assert.match(notices, new RegExp(`^## ${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} \\d`, 'm'), `no notice for ${name}`);
    }
    for (const name of ['fast-xml-parser', 'fflate']) {
      const license = await readFile(path.join(ROOT, 'node_modules', name, 'LICENSE'), 'utf8');
      assert.ok(notices.includes(license.replace(/\r\n/g, '\n').trim()), `incomplete upstream notice for ${name}`);
    }
    assert.match(notices, /The above copyright notice and this permission notice shall be included/);
  });

  it('finds the package directory of scoped, nested and Windows-style input paths', () => {
    assert.deepEqual(
      skillFiles.bundledPackageDirs([
        'runtime/src/cli/index.ts',
        'node_modules/fflate/esm/index.mjs',
        'node_modules/@nodable/entities/src/index.js',
        'node_modules\\strnum\\strnum.js',
        'node_modules/a/node_modules/b/lib/x.js',
        'node_modules/fflate/esm/other.mjs',
      ]),
      ['node_modules/@nodable/entities', 'node_modules/a/node_modules/b', 'node_modules/fflate', 'node_modules/strnum'],
    );
  });

  it('uses the verified upstream notice for the exact package that omits it', async () => {
    const notice = await skillFiles.packageNotice(path.join(ROOT, 'node_modules/@nodable/entities'));
    const upstream = await readFile(path.join(ROOT, 'scripts/licenses/nodable-entities-3.1.0.LICENSE'), 'utf8');
    assert.equal(notice.text, upstream.trim());
    assert.match(notice.text, /Copyright \(c\) 2026 Nodable/);
  });

  it('requires a verified license for other packages, even when they declare MIT', async () => {
    await withTempDir(async (dir) => {
      const mit = path.join(dir, 'mit-no-file');
      await mkdir(mit);
      await writeFile(
        path.join(mit, 'package.json'),
        JSON.stringify({ name: '@nodable/entities', version: '4.0.0', license: 'MIT', author: 'Example maintainers' }),
      );
      await assert.rejects(skillFiles.packageNotice(mit), /entities@4\.0\.0 is bundled but has no license file/);

      const other = path.join(dir, 'gpl-no-file');
      await mkdir(other);
      await writeFile(path.join(other, 'package.json'), JSON.stringify({ name: 'gpl-no-file', version: '1.0.0', license: 'GPL-3.0' }));
      await assert.rejects(skillFiles.packageNotice(other), /gpl-no-file@1\.0\.0 is bundled but has no license file/);

      const withFile = path.join(dir, 'with-file');
      await mkdir(withFile);
      await writeFile(path.join(withFile, 'package.json'), JSON.stringify({ name: 'with-file', version: '2.0.0', license: 'ISC' }));
      await writeFile(path.join(withFile, 'LICENSE.md'), 'ISC License\r\n\r\nCopyright (c) Someone\r\n');
      const fromFile = await skillFiles.packageNotice(withFile);
      assert.equal(fromFile.text, 'ISC License\n\nCopyright (c) Someone');
      assert.equal(fromFile.note, undefined);
    });
  });

  it('--check reports a skill folder that lacks LICENSE or THIRD_PARTY_NOTICES.md', async () => {
    await withTempDir(async (dir) => {
      const files = new Map([
        ['scripts/sf-model.mjs', 'bundle\n'],
        ['LICENSE', 'license\n'],
        ['THIRD_PARTY_NOTICES.md', 'notices\n'],
      ]);
      await mkdir(path.join(dir, 'skill-a', 'scripts'), { recursive: true });
      await writeFile(path.join(dir, 'skill-a', 'scripts', 'sf-model.mjs'), 'bundle\n');
      assert.deepEqual(await skillFiles.staleSkillFiles(dir, ['skill-a'], files), [
        path.join('skill-a', 'LICENSE'),
        path.join('skill-a', 'THIRD_PARTY_NOTICES.md'),
      ]);
      await writeFile(path.join(dir, 'skill-a', 'LICENSE'), 'license\n');
      await writeFile(path.join(dir, 'skill-a', 'THIRD_PARTY_NOTICES.md'), 'old notices\n');
      assert.deepEqual(await skillFiles.staleSkillFiles(dir, ['skill-a'], files), [path.join('skill-a', 'THIRD_PARTY_NOTICES.md')]);
      await writeFile(path.join(dir, 'skill-a', 'THIRD_PARTY_NOTICES.md'), 'notices\n');
      assert.deepEqual(await skillFiles.staleSkillFiles(dir, ['skill-a'], files), []);
    });
  });
});

describe('SKILL.md run instructions', () => {
  it('every skill runs the bundle by its full path from the user project, not from the skill folder', async () => {
    const names = await skillNames();
    assert.equal(names.length, 10);
    for (const name of names) {
      const text = await readFile(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(text, /Run (the CLI )?from this skill's folder/, name);
      assert.match(text, /node <this skill's directory>\/scripts\/sf-model\.mjs/, name);
      assert.match(text, /resolve against the current directory/, name);
      assert.match(text, /`demo` is invented data/, name);
      assert.doesNotMatch(text, /--path \.\/force-app\/\.\./, name);
    }
  });
});

describe('repository packaging', () => {
  it('checks out text files with LF line endings', async () => {
    const attributes = await readFile(path.join(ROOT, '.gitattributes'), 'utf8');
    assert.match(attributes, /^\* text=auto eol=lf$/m);
  });

  it('declares no bin that points at TypeScript, which Node will not run from node_modules', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as { bin?: string | Record<string, string> };
    const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
    for (const bin of bins) assert.doesNotMatch(bin, /\.ts$/);
  });

  it('the example SFDX project has an sfdx-project.json whose package directory exists', async () => {
    const project = path.join(ROOT, 'examples', 'sfdx-project');
    const config = JSON.parse(await readFile(path.join(project, 'sfdx-project.json'), 'utf8')) as {
      packageDirectories: { path: string; default?: boolean }[];
    };
    const main = config.packageDirectories.find((d) => d.default);
    assert.ok(main);
    assert.ok((await readdir(path.join(project, main.path))).length > 0);
  });

  it('INSTALLATION.md installs Cursor project skills into the user project as copies', async () => {
    const doc = await readFile(path.join(ROOT, 'INSTALLATION.md'), 'utf8');
    assert.doesNotMatch(doc, /ln -s "\$PWD"\/skills\/\* \.cursor\/skills\//);
    assert.match(doc, /cp -R skills\/\* \/path\/to\/your-project\/\.cursor\/skills\//);
  });
});
