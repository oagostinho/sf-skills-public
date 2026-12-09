// export-schema --format sfdx-xml with a folder as --output: a source-format tree that loads back.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { XMLValidator } from 'fast-xml-parser';
import { runCli } from '../src/cli/index.ts';
import { diffModels } from '../src/core/diff.ts';
import { exportSchema, writeSfdxXmlTree } from '../src/core/export.ts';
import { loadDemo } from '../src/core/ingest/demo.ts';
import { loadMetadata } from '../src/core/ingest/metadata.ts';
import { ModelIndex } from '../src/core/query.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/sfdx-project');

const run = async (...argv: string[]) => {
  let out = '';
  let err = '';
  const code = await runCli(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err };
};

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

const withTempDir = async (fn: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sf-model-export-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe('sfdx-xml export to a folder', () => {
  it('writes one file per document and loads back with --source sfdx', () =>
    withTempDir(async (dir) => {
      const outDir = path.join(dir, 'force-app');
      const exported = await run('export-schema', '--source', 'demo', '--format', 'sfdx-xml', '--output', `${outDir}/`);
      assert.equal(exported.code, 0, exported.err);
      const summary = JSON.parse(exported.out) as { directory: string; objectFiles: number; fieldFiles: number; skipped: string[] };
      assert.equal(summary.directory, outDir);
      assert.deepEqual(summary.skipped, []);

      const files = await listFiles(outDir);
      assert.equal(files.length, summary.objectFiles + summary.fieldFiles);
      for (const f of files) {
        assert.match(f, /^objects\/([A-Za-z0-9_]+)\/(?:\1\.object-meta\.xml|fields\/[A-Za-z0-9_]+\.field-meta\.xml)$/);
        const text = await readFile(path.join(outDir, f), 'utf8');
        assert.ok(text.startsWith('<?xml'), f);
        assert.doesNotMatch(text, /<!-- file:/);
        assert.equal(XMLValidator.validate(text), true, f);
      }

      // The same documents as the stdout preview, split at its markers.
      const preview = (await run('export-schema', '--source', 'demo', '--format', 'sfdx-xml')).out;
      const previewPaths = [...preview.matchAll(/<!-- file: ([^\n]+) -->/g)].map((m) => m[1]!).sort();
      assert.deepEqual(files, previewPaths);

      const loaded = await run('objects', '--source', 'sfdx', '--path', outDir);
      assert.equal(loaded.code, 0, loaded.err);
      const demo = new ModelIndex(await loadDemo());
      const reloaded = await run('describe', '--source', 'sfdx', '--path', outDir, '--object', 'Project__c');
      assert.equal(reloaded.code, 0, reloaded.err);
      const project = JSON.parse(reloaded.out) as { fields: { apiName: string }[] };
      // Stored custom fields, plus Name, which the object file's <nameField> declares.
      const expected = [...demo.object('Project__c').fields.filter((f) => f.custom && !f.calculated).map((f) => f.apiName), 'Name'].sort();
      assert.deepEqual(project.fields.map((f) => f.apiName).sort(), expected);
      for (const name of demo.model.objects.filter((o) => !o.stub && o.kind !== 'system').map((o) => o.apiName)) {
        assert.ok(loaded.out.includes(`"${name}"`), name);
      }
    }));

  it('treats an existing empty directory as a folder target and refuses a non-empty one', () =>
    withTempDir(async (dir) => {
      const first = await run('export-schema', '--source', 'demo', '--format', 'sfdx-xml', '--objects', 'Region__c', '--output', dir);
      assert.equal(first.code, 0, first.err);
      const regionFile = path.join(dir, 'objects/Region__c/Region__c.object-meta.xml');
      await writeFile(regionFile, 'hand-edited', 'utf8');

      const again = await run('export-schema', '--source', 'demo', '--format', 'sfdx-xml', '--objects', 'Region__c', '--output', dir);
      assert.equal(again.code, 1);
      assert.match(again.err, /is not empty/);
      assert.equal(await readFile(regionFile, 'utf8'), 'hand-edited');
    }));

  it('still writes the concatenated preview to a file path', () =>
    withTempDir(async (dir) => {
      const file = path.join(dir, 'objects.xml');
      const r = await run('export-schema', '--source', 'demo', '--format', 'sfdx-xml', '--objects', 'Region__c', '--output', file);
      assert.equal(r.code, 0, r.err);
      assert.match(await readFile(file, 'utf8'), /^<!-- file: objects\/Region__c\/Region__c\.object-meta\.xml -->\n<\?xml/);
    }));

  it('marks a custom object as missing what a new object needs', async () => {
    const xml = exportSchema(new ModelIndex(await loadDemo()), { format: 'sfdx-xml', objects: ['Project__c', 'Account'] });
    const project = xml.slice(xml.indexOf('Project__c.object-meta.xml'));
    const projectDoc = project.slice(0, project.indexOf('</CustomObject>'));
    // The demo's Project__c Name is a required string, so a Text name field.
    assert.match(projectDoc, /<nameField>\n {4}<label>[^<]+<\/label>\n {4}<type>Text<\/type>\n {2}<\/nameField>/);
    assert.match(projectDoc, /add <pluralLabel> and <deploymentStatus>; the source model/);
    const account = xml.slice(xml.indexOf('Account.object-meta.xml'));
    assert.doesNotMatch(account.slice(0, account.indexOf('</CustomObject>')), /nameField|pluralLabel/);
  });

  it('writes <nameField> only when the Name type is known, and no invented label for a standard object', async () => {
    const model = await loadDemo();
    const project = model.objects.find((o) => o.apiName === 'Project__c')!;
    // Describe calls an Auto Number name "string" and does not require it: the type is not guessed.
    project.fields = project.fields.map((f) => (f.apiName === 'Name' ? { ...f, required: false } : f));
    const account = model.objects.find((o) => o.apiName === 'Account')!;
    account.label = null;
    const xml = exportSchema(new ModelIndex(model), { format: 'sfdx-xml', objects: ['Project__c', 'Account'] });
    const projectDoc = xml.slice(xml.indexOf('Project__c.object-meta.xml'));
    assert.doesNotMatch(projectDoc.slice(0, projectDoc.indexOf('</CustomObject>')), /^ {2}<nameField>$/m);
    assert.match(projectDoc, /add <nameField>, <pluralLabel> and <deploymentStatus>/);
    const accountDoc = xml.slice(xml.indexOf('Account.object-meta.xml'));
    assert.doesNotMatch(accountDoc.slice(0, accountDoc.indexOf('</CustomObject>')), /<label>/);
  });

  it('round-trips an SFDX project through a folder export without losing Name or inventing labels', () =>
    withTempDir(async (dir) => {
      const source = await loadMetadata(EXAMPLE);
      const outDir = path.join(dir, 'rt');
      await writeSfdxXmlTree(new ModelIndex(source), {}, outDir);
      const invoice = await readFile(path.join(outDir, 'objects', 'Invoice__c', 'Invoice__c.object-meta.xml'), 'utf8');
      assert.match(invoice, /<nameField>\n {4}<label>Invoice Number<\/label>\n {4}<type>AutoNumber<\/type>/);
      assert.match(invoice, /add <displayFormat> in <nameField>, <pluralLabel> and <deploymentStatus>/);

      const diff = diffModels(new ModelIndex(source), new ModelIndex(await loadMetadata(outDir)));
      assert.deepEqual(diff.fieldsNotCompared, []);
      assert.deepEqual(diff.objectsModified.flatMap((m) => m.metadataChanges), []);
      // Only the formula field, which the export lists as not written, differs.
      assert.deepEqual(diff.objectsModified.flatMap((m) => m.fieldsRemoved.map((f) => `${m.apiName}.${f}`)), ['Invoice__c.Total_With_Tax__c']);
      assert.equal(diff.objectsModified.flatMap((m) => m.fieldsModified).length, 0);
    }));

  it('marks a custom metadata type and a platform event as missing what a new object needs', async () => {
    const xml = exportSchema(new ModelIndex(await loadDemo()), { format: 'sfdx-xml', objects: ['Feature_Flag__mdt', 'Order_Shipped__e'] });
    for (const name of ['Feature_Flag__mdt', 'Order_Shipped__e']) {
      const doc = xml.slice(xml.indexOf(`${name}.object-meta.xml`));
      assert.match(doc.slice(0, doc.indexOf('</CustomObject>')), /add <pluralLabel> and the other elements its type needs/, name);
    }
  });

  it('never writes outside the folder, whatever the object and field names', () =>
    withTempDir(async (dir) => {
      const model = await loadDemo();
      const region = model.objects.find((o) => o.apiName === 'Region__c')!;
      const code = region.fields.find((f) => f.apiName === 'Code__c')!;
      model.objects.push({ ...region, apiName: '../../Evil__c', fields: [] });
      model.objects.push({ ...region, apiName: '..', fields: [] });
      region.fields.push({ ...code, apiName: '../../../Escape__c' }, { ...code, apiName: 'a\\..\\..\\b__c' });
      const outDir = path.join(dir, 'out', 'nested');
      const result = await writeSfdxXmlTree(new ModelIndex(model), {}, outDir);
      assert.deepEqual(
        result.skipped.sort(),
        ['..', '../../Evil__c', 'Region__c.../../../Escape__c', 'Region__c.a\\..\\..\\b__c'].sort(),
      );
      assert.deepEqual(await readdir(dir), ['out']);
      assert.deepEqual(await readdir(path.join(dir, 'out')), ['nested']);
      assert.deepEqual(await readdir(path.join(outDir, 'objects', 'Region__c', 'fields')), ['Code__c.field-meta.xml']);
    }));
});

describe('sfdx-xml element order', () => {
  // The Metadata API rejects CustomObject and CustomField children that are not in schema order:
  // alphabetical, with fullName first in a field.
  const childNames = (xml: string, root: string): string[] => {
    const body = xml.slice(xml.indexOf(`<${root} `), xml.lastIndexOf(`</${root}>`));
    return [...body.matchAll(/^ {2}<([A-Za-z]+)>/gm)].map((m) => m[1]!);
  };
  const isSorted = (names: string[]) =>
    names.every((n, i) => i === 0 || names[i - 1]!.toLowerCase() <= n.toLowerCase());

  it('writes object and field children in schema order for the demo and the example project', async () => {
    const sources = [await loadDemo(), await loadMetadata(EXAMPLE)];
    for (const model of sources) {
      await withTempDir(async (dir) => {
        await writeSfdxXmlTree(new ModelIndex(model), {}, path.join(dir, 'out'));
        let checked = 0;
        for (const file of await listFiles(path.join(dir, 'out'))) {
          const xml = await readFile(path.join(dir, 'out', file), 'utf8');
          if (file.endsWith('.object-meta.xml')) {
            const names = childNames(xml, 'CustomObject');
            assert.ok(isSorted(names), `${file}: ${names.join(', ')}`);
          } else {
            const names = childNames(xml, 'CustomField');
            assert.equal(names[0], 'fullName', file);
            assert.ok(isSorted(names.slice(1)), `${file}: ${names.join(', ')}`);
          }
          checked++;
        }
        assert.ok(checked > 5);
      });
    }
  });
});
