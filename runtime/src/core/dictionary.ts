// pgModeler-inspired Data Dictionary exporter in self-contained HTML (XSS-safe) or Markdown.
import { summarizeFieldFls } from './fls.ts';
import { toMermaid } from './mermaid.ts';
import type { Field, ObjectKind, SharingAxis, SObject } from './model.ts';
import type { ModelIndex } from './query.ts';
import { neighbourhood, selectForExport } from './query.ts';

export interface DataDictionaryOptions {
  format?: 'markdown' | 'html';
  objects?: string[];
  kinds?: ObjectKind[];
  namespace?: string;
  layer?: string;
  tag?: string;
  includeStubs?: boolean;
  includeSystem?: boolean;
  includeMermaid?: boolean;
  includeFlsDetails?: boolean;
  title?: string;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function escapeHtml(raw: string): string {
  return raw
    // Characters XML 1.0 cannot carry at all, even escaped.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Free text placed in Markdown (headings, list items, table cells). Labels, descriptions and notes
 * come from metadata files and tool arguments, so they must not be able to open HTML, start a new
 * block, break a table row or form a link.
 */
function md(raw: string): string {
  return raw
    .replace(/\r?\n|\r/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[|`[\]]/g, (c) => `\\${c}`);
}

/** Text placed inside a `code span`: backslashes are literal there, so only the delimiters are handled. */
function mdCode(raw: string): string {
  return raw.replace(/\r?\n|\r/g, ' ').replace(/`/g, "'").replace(/\|/g, '\\|');
}

const escapeMdCell = md;

/** OWD counts for exactly the objects in this document, so the overview matches the object list. */
function sharingTally(objects: SObject[]): { internal: Record<string, number>; external: Record<string, number>; conflicts: number } {
  const tally = { internal: {} as Record<string, number>, external: {} as Record<string, number>, conflicts: 0 };
  for (const o of objects) {
    if (o.stub || (o.kind !== 'standard' && o.kind !== 'custom')) continue;
    tally.internal[o.sharing.internal.level] = (tally.internal[o.sharing.internal.level] ?? 0) + 1;
    tally.external[o.sharing.external.level] = (tally.external[o.sharing.external.level] ?? 0) + 1;
    if (o.sharing.internal.status === 'conflict' || o.sharing.external.status === 'conflict') tally.conflicts++;
  }
  return tally;
}

function safeHex(color: string | undefined, fallback: string): string {
  return color && HEX_COLOR.test(color) ? color : fallback;
}

function fieldFlags(o: SObject['fields'][number]): string {
  const flags: string[] = [];
  if (o.apiName === 'Id') flags.push('PK');
  if (o.referenceTo.length > 0) flags.push(o.relationshipKind === 'masterDetail' ? 'MD/FK' : 'FK');
  if (o.required && o.apiName !== 'Id') flags.push('REQ');
  if (o.unique) flags.push('UQ');
  if (o.externalId) flags.push('EXT');
  if (o.calculated) flags.push('CALC');
  return flags.join(', ');
}

function flsLabel(f: Field): string {
  const s = summarizeFieldFls(f);
  if (s.status === 'notPermissionable') return 'N/A';
  if (s.status === 'unknown') return 'Unknown';
  const base = s.readCount === 0 && s.editCount === 0 ? '0 grants' : `${s.readCount}R / ${s.editCount}E`;
  return s.inheritedFrom ? `${base} (via ${s.inheritedFrom})` : base;
}

function axisText(axis: SharingAxis): string {
  const ev = axis.evidence.map((e) => `${e.source}="${e.raw}" (${e.ref})`).join('; ');
  return `${axis.level} [${axis.status}]${ev ? ` — ${ev}` : ''}`;
}

function renderMarkdown(index: ModelIndex, objects: SObject[], opts: DataDictionaryOptions): string {
  const src = index.model.source;
  const title = opts.title ?? `${src.label} — Salesforce Data Dictionary`;
  const ann = index.model.annotations;
  const report = sharingTally(objects);

  const lines: string[] = [
    `# ${md(title)}`,
    '',
    `- **Source**: \`${mdCode(src.type)}\` (\`${mdCode(src.label)}\`${src.apiVersion ? `, API v${md(src.apiVersion)}` : ''})`,
    `- **Captured At**: ${md(src.capturedAt)}`,
    `- **Objects Included**: ${objects.length}`,
    `- **Total Fields**: ${objects.reduce((n, o) => n + o.fields.length, 0)}`,
    '',
    '## Sharing Overview',
    '',
    `- **Internal OWD counts**: ${Object.entries(report.internal).map(([k, v]) => `${md(k)}: ${v}`).join(', ') || 'none'}`,
    `- **External OWD counts**: ${Object.entries(report.external).map(([k, v]) => `${md(k)}: ${v}`).join(', ') || 'none'}`,
    `- **Conflicts**: ${report.conflicts}`,
    '',
  ];

  if (ann && (ann.layers.length > 0 || ann.tags.length > 0 || ann.notes.length > 0)) {
    lines.push('## Annotations (Layers, Tags & Notes)', '');
    if (ann.layers.length > 0) {
      lines.push('### Layers', '');
      for (const l of ann.layers) {
        lines.push(`- **${md(l.name)}** (${l.objects.length} objects)${l.description ? `: ${md(l.description)}` : ''}`);
      }
      lines.push('');
    }
    if (ann.tags.length > 0) {
      lines.push('### Tags', '');
      for (const t of ann.tags) {
        lines.push(`- **${md(t.name)}** (\`${safeHex(t.color, '#2563eb')}\`, ${t.objects.length} objects)${t.description ? `: ${md(t.description)}` : ''}`);
      }
      lines.push('');
    }
    const modelNotes = ann.notes.filter((n) => !n.targetObject);
    if (modelNotes.length > 0) {
      lines.push('### Model Notes', '');
      for (const n of modelNotes) {
        lines.push(`- **${md(n.title ?? n.id)}**${n.layer ? ` (${md(n.layer)})` : ''}: ${md(n.body)}`);
      }
      lines.push('');
    }
  }

  if (opts.includeMermaid && objects.length > 0) {
    const seeds = objects.slice(0, 40).map((o) => o.apiName);
    const n = neighbourhood(index, seeds, { depth: 0, maxObjects: 40 });
    lines.push('## ER Diagram', '', '```mermaid', toMermaid(index, n.objects, n.relationships, { fields: 'keys' }), '```', '');
  }

  lines.push('## Object Index', '', '| API Name | Label | Kind | Fields | Internal OWD | External OWD |', '| --- | --- | --- | ---: | --- | --- |');
  for (const o of objects) {
    const anchor = o.apiName.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    lines.push(
      `| [${md(o.apiName)}](#${anchor}) | ${escapeMdCell(o.label ?? '')} | ${md(o.kind)} | ${o.fields.length} | ${md(o.sharing.internal.level)} | ${md(o.sharing.external.level)} |`,
    );
  }

  for (const o of objects) {
    const objLayers = (ann?.layers ?? []).filter((l) => l.objects.includes(o.apiName)).map((l) => l.name);
    const objTags = (ann?.tags ?? []).filter((t) => t.objects.includes(o.apiName)).map((t) => t.name);
    const objNotes = (ann?.notes ?? []).filter((n) => n.targetObject === o.apiName);

    lines.push('', `## ${md(o.apiName)}`, '');
    if (o.label) lines.push(`- **Label**: ${md(o.label)}`);
    lines.push(`- **Kind**: \`${mdCode(o.kind)}\`${o.namespace ? ` (namespace \`${mdCode(o.namespace)}\`)` : ''}${o.keyPrefix ? `, keyPrefix \`${mdCode(o.keyPrefix)}\`` : ''}`);
    if (o.description) lines.push(`- **Description**: ${md(o.description)}`);
    lines.push(`- **Internal OWD**: ${md(axisText(o.sharing.internal))}`);
    lines.push(`- **External OWD**: ${md(axisText(o.sharing.external))}`);
    if (o.sharing.controlledBy.length > 0) lines.push(`- **Controlled By**: ${md(o.sharing.controlledBy.join(', '))}`);
    if (objLayers.length > 0) lines.push(`- **Layers**: ${md(objLayers.join(', '))}`);
    if (objTags.length > 0) lines.push(`- **Tags**: ${md(objTags.join(', '))}`);

    if (objNotes.length > 0) {
      lines.push('', '### Notes', '');
      for (const n of objNotes) {
        lines.push(`- **${md(n.title ?? n.id)}**: ${md(n.body)}`);
      }
    }

    if (o.fields.length > 0) {
      lines.push('', '### Fields', '', '| Field | Label | Type | Flags | FLS | Reference To | Description |', '| --- | --- | --- | --- | --- | --- | --- |');
      for (const f of o.fields) {
        const typeStr = f.length ? `${f.type}(${f.length})` : f.precision ? `${f.type}(${f.precision},${f.scale ?? 0})` : f.type;
        lines.push(
          `| \`${mdCode(f.apiName)}\` | ${escapeMdCell(f.label ?? '')} | ${escapeMdCell(typeStr)} | ${fieldFlags(f)} | ${escapeMdCell(flsLabel(f))} | ${escapeMdCell(f.referenceTo.join(', '))} | ${escapeMdCell(f.description ?? '')} |`,
        );
      }
      if (opts.includeFlsDetails) {
        const detailed = o.fields.filter((f) => f.fls && f.fls.grants.length > 0);
        if (detailed.length > 0) {
          lines.push('', '#### Field-Level Security Grants', '');
          for (const f of detailed) {
            const grantList = f.fls!.grants
              .map((g) => `${md(g.kind)} ${escapeMdCell(g.principal)} (${g.edit ? 'R/W' : g.read ? 'R' : 'None'})`)
              .join(', ');
            lines.push(`- \`${mdCode(f.apiName)}\`: ${grantList}`);
          }
        }
      }
    }

    const out = index.out(o.apiName);
    const inc = index.in(o.apiName);
    if (out.length > 0 || inc.length > 0) {
      lines.push('', '### Relationships', '', '| Direction | Field | Related Object | Kind | Cascade Delete |', '| --- | --- | --- | --- | --- |');
      for (const r of out) {
        lines.push(`| Outgoing -&gt; | \`${mdCode(r.field)}\` | ${escapeMdCell(r.to)} | ${md(r.kind)} | ${r.cascadeDelete ? 'yes' : 'no'} |`);
      }
      for (const r of inc) {
        lines.push(`| &lt;- Incoming | \`${mdCode(r.from)}.${mdCode(r.field)}\` | ${escapeMdCell(r.from)} | ${md(r.kind)} | ${r.cascadeDelete ? 'yes' : 'no'} |`);
      }
    }
  }

  return lines.join('\n') + '\n';
}

function renderHtml(index: ModelIndex, objects: SObject[], opts: DataDictionaryOptions): string {
  const src = index.model.source;
  const title = opts.title ?? `${src.label} — Salesforce Data Dictionary`;
  const ann = index.model.annotations;
  const report = sharingTally(objects);

  const objectSections = objects
    .map((o) => {
      const id = escapeHtml(o.apiName.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
      const objTags = (ann?.tags ?? []).filter((t) => t.objects.includes(o.apiName));
      const objLayers = (ann?.layers ?? []).filter((l) => l.objects.includes(o.apiName));
      const objNotes = (ann?.notes ?? []).filter((n) => n.targetObject === o.apiName);

      const tagPills = objTags
        .map(
          (t) =>
            `<span class="pill" style="background:${safeHex(t.color, '#2563eb')};color:#fff">${escapeHtml(t.name)}</span>`,
        )
        .join(' ');
      const layerPills = objLayers
        .map((l) => `<span class="pill pill-muted">${escapeHtml(l.name)}</span>`)
        .join(' ');

      const fieldRows = o.fields
        .map((f) => {
          const typeStr = f.length ? `${f.type}(${f.length})` : f.precision ? `${f.type}(${f.precision},${f.scale ?? 0})` : f.type;
          return `<tr>
<td><code>${escapeHtml(f.apiName)}</code></td>
<td>${escapeHtml(f.label ?? '')}</td>
<td>${escapeHtml(typeStr)}</td>
<td>${escapeHtml(fieldFlags(f))}</td>
<td>${escapeHtml(flsLabel(f))}</td>
<td>${escapeHtml(f.referenceTo.join(', '))}</td>
<td>${escapeHtml(f.description ?? '')}</td>
</tr>`;
        })
        .join('\n');

      const flsDetailsHtml =
        opts.includeFlsDetails && o.fields.some((f) => f.fls && f.fls.grants.length > 0)
          ? `<h4>Field-Level Security Grants</h4><ul>${o.fields
              .filter((f) => f.fls && f.fls.grants.length > 0)
              .map(
                (f) =>
                  `<li><code>${escapeHtml(f.apiName)}</code>: ${f.fls!.grants
                    .map((g) => `${escapeHtml(g.kind)} <strong>${escapeHtml(g.principal)}</strong> (${g.edit ? 'R/W' : g.read ? 'R' : 'None'})`)
                    .join(', ')}</li>`,
              )
              .join('')}</ul>`
          : '';

      const out = index.out(o.apiName);
      const inc = index.in(o.apiName);
      const relRows = [
        ...out.map(
          (r) =>
            `<tr><td>Outgoing &rarr;</td><td><code>${escapeHtml(r.field)}</code></td><td>${escapeHtml(r.to)}</td><td>${escapeHtml(r.kind)}</td><td>${r.cascadeDelete ? 'yes' : 'no'}</td></tr>`,
        ),
        ...inc.map(
          (r) =>
            `<tr><td>&larr; Incoming</td><td><code>${escapeHtml(r.from)}.${escapeHtml(r.field)}</code></td><td>${escapeHtml(r.from)}</td><td>${escapeHtml(r.kind)}</td><td>${r.cascadeDelete ? 'yes' : 'no'}</td></tr>`,
        ),
      ].join('\n');

      const conflictNote =
        o.sharing.internal.status === 'conflict' && o.sharing.internal.note
          ? `<div class="callout-warn">${escapeHtml(o.sharing.internal.note)}</div>`
          : '';

      const notesHtml =
        objNotes.length > 0
          ? `<h4>Notes</h4><ul>${objNotes.map((n) => `<li><strong>${escapeHtml(n.title ?? n.id)}:</strong> ${escapeHtml(n.body)}</li>`).join('')}</ul>`
          : '';

      return `<section class="obj-card" id="${id}">
  <div class="obj-header">
    <h2>${escapeHtml(o.apiName)} ${o.label ? `<span class="muted">(${escapeHtml(o.label)})</span>` : ''}</h2>
    <div>${layerPills} ${tagPills}</div>
  </div>
  <p class="meta">
    Kind: <code>${escapeHtml(o.kind)}</code>
    ${o.namespace ? ` &middot; Namespace: <code>${escapeHtml(o.namespace)}</code>` : ''}
    ${o.keyPrefix ? ` &middot; KeyPrefix: <code>${escapeHtml(o.keyPrefix)}</code>` : ''}
    &middot; Internal OWD: <span class="badge ${o.sharing.internal.status === 'conflict' ? 'badge-warn' : ''}">${escapeHtml(o.sharing.internal.level)} (${escapeHtml(o.sharing.internal.status)})</span>
    &middot; External OWD: <span class="badge">${escapeHtml(o.sharing.external.level)} (${escapeHtml(o.sharing.external.status)})</span>
  </p>
  ${o.description ? `<p>${escapeHtml(o.description)}</p>` : ''}
  ${conflictNote}
  ${notesHtml}
  ${
    o.fields.length > 0
      ? `<h3>Fields (${o.fields.length})</h3>
  <table><thead><tr><th>API Name</th><th>Label</th><th>Type</th><th>Flags</th><th>FLS</th><th>Reference To</th><th>Description</th></tr></thead><tbody>${fieldRows}</tbody></table>${flsDetailsHtml}`
      : '<p class="muted">No fields loaded.</p>'
  }
  ${
    relRows
      ? `<h3>Relationships</h3>
  <table><thead><tr><th>Direction</th><th>Field</th><th>Related Object</th><th>Kind</th><th>Cascade Delete</th></tr></thead><tbody>${relRows}</tbody></table>`
      : ''
  }
</section>`;
    })
    .join('\n');

  const modelNotes = (ann?.notes ?? []).filter((n) => !n.targetObject);
  const annotationsHtml =
    ann && (ann.layers.length > 0 || ann.tags.length > 0 || modelNotes.length > 0)
      ? `<section class="obj-card">
    <h2>Annotations</h2>
    ${ann.layers.length > 0 ? `<h3>Layers</h3><ul>${ann.layers.map((l) => `<li><strong>${escapeHtml(l.name)}</strong> (${l.objects.length} objects)${l.description ? `: ${escapeHtml(l.description)}` : ''}</li>`).join('')}</ul>` : ''}
    ${ann.tags.length > 0 ? `<h3>Tags</h3><ul>${ann.tags.map((t) => `<li><span class="pill" style="background:${safeHex(t.color, '#2563eb')};color:#fff">${escapeHtml(t.name)}</span> (${t.objects.length} objects)${t.description ? `: ${escapeHtml(t.description)}` : ''}</li>`).join('')}</ul>` : ''}
    ${modelNotes.length > 0 ? `<h3>Model Notes</h3><ul>${modelNotes.map((n) => `<li><strong>${escapeHtml(n.title ?? n.id)}</strong>${n.layer ? ` (${escapeHtml(n.layer)})` : ''}: ${escapeHtml(n.body)}</li>`).join('')}</ul>` : ''}
  </section>`
      : '';

  let mermaidHtml = '';
  if (opts.includeMermaid && objects.length > 0) {
    const n = neighbourhood(index, objects.slice(0, 40).map((o) => o.apiName), { depth: 0, maxObjects: 40 });
    mermaidHtml = `<section class="obj-card">
    <h2>ER Diagram (Mermaid source)</h2>
    <pre class="mermaid-source">${escapeHtml(toMermaid(index, n.objects, n.relationships, { fields: 'keys' }))}</pre>
  </section>`;
  }

  const tocRows = objects
    .map((o) => {
      const id = escapeHtml(o.apiName.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
      return `<tr><td><a href="#${id}"><code>${escapeHtml(o.apiName)}</code></a></td><td>${escapeHtml(o.label ?? '')}</td><td>${escapeHtml(o.kind)}</td><td>${o.fields.length}</td><td>${escapeHtml(o.sharing.internal.level)}</td><td>${escapeHtml(o.sharing.external.level)}</td></tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5;color:#0f172a;background:#f8fafc;margin:0;padding:24px}
  main{max-width:1180px;margin:0 auto}
  h1,h2,h3,h4{color:#0f172a;margin-top:0}
  .meta{color:#475569;font-size:.9rem}
  .muted{color:#64748b;font-weight:400}
  .obj-card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:20px;margin:20px 0;box-shadow:0 1px 2px rgba(15,23,42,.04)}
  .obj-header{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px}
  table{width:100%;border-collapse:collapse;font-size:.88rem;margin:10px 0 16px}
  th,td{border:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}
  th{background:#f1f5f9;font-weight:600}
  pre{background:#f1f5f9;padding:12px;border-radius:6px;overflow:auto;font-size:.8rem}
  code{background:#f1f5f9;padding:1px 4px;border-radius:4px;font-size:.86em}
  .badge{display:inline-block;padding:1px 7px;border-radius:999px;background:#e2e8f0;color:#0f172a;font-size:.82em;font-weight:600}
  .badge-warn{background:#fef3c7;color:#92400e}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.78em;font-weight:600}
  .pill-muted{background:#e2e8f0;color:#334155}
  .callout-warn{background:#fffbeb;border-left:4px solid #f59e0b;padding:8px 12px;margin:8px 0;font-size:.9rem;color:#78350f}
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="meta">Source: <code>${escapeHtml(src.type)}</code> (${escapeHtml(src.label)}${src.apiVersion ? `, API v${escapeHtml(src.apiVersion)}` : ''}) &middot; Captured: ${escapeHtml(src.capturedAt)} &middot; Objects: ${objects.length} &middot; Conflicts: ${report.conflicts}</p>
  <section class="obj-card">
    <h2>Object Index</h2>
    <table><thead><tr><th>API Name</th><th>Label</th><th>Kind</th><th>Fields</th><th>Internal OWD</th><th>External OWD</th></tr></thead><tbody>${tocRows}</tbody></table>
  </section>
  ${annotationsHtml}
  ${mermaidHtml}
  ${objectSections}
</main>
</body>
</html>
`;
}

export function generateDataDictionary(index: ModelIndex, opts: DataDictionaryOptions = {}): string {
  const objects = selectForExport(index, opts);
  const format = opts.format ?? 'markdown';
  if (format !== 'html' && format !== 'markdown') {
    throw new Error(`Unknown data dictionary format "${String(format)}". Expected markdown or html.`);
  }
  return format === 'html'
    ? renderHtml(index, objects, opts)
    : renderMarkdown(index, objects, opts);
}
