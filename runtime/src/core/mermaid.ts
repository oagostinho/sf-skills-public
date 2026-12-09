// Mermaid erDiagram text for a set of objects. Agent hosts render it; it is also plain to read.
import type { Field, Relationship } from './model.ts';
import type { ModelIndex } from './query.ts';

export interface MermaidOptions {
  /** none: boxes only. keys: Id, Name and relationship fields. all: every field, up to maxFieldsPerObject. */
  fields?: 'none' | 'keys' | 'all';
  maxFieldsPerObject?: number;
  /** Put the internal sharing default in each box title. */
  showSharing?: boolean;
}

const word = (s: string): string => s.replace(/[^A-Za-z0-9_]/g, '_') || 'x';
// Text inside a quoted label: one line, and no quote or backtick, so it can neither end the label nor
// close the Markdown fence the diagram is printed in.
const quote = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/["`]/g, "'");

function fieldLine(f: Field): string {
  const keys: string[] = [];
  if (f.apiName === 'Id') keys.push('PK');
  if (f.referenceTo.length > 0) keys.push('FK');
  if (f.unique || f.externalId) keys.push('UK');
  const notes: string[] = [];
  if (f.relationshipKind && f.relationshipKind !== 'lookup') notes.push(f.relationshipKind);
  if (f.referenceTo.length > 1) notes.push(`polymorphic: ${f.referenceTo.join(', ')}`);
  if (f.required && f.apiName !== 'Id') notes.push('required');
  return `    ${word(f.type)} ${word(f.apiName)}${keys.length ? ` ${keys.join(', ')}` : ''}${notes.length ? ` "${quote(notes.join('; '))}"` : ''}`;
}

// Parent on the left, child on the right. A solid line is an identifying (master-detail)
// relationship, a dashed line a lookup. The parent side is "exactly one" when the field is required.
function edgeLine(r: Relationship): string {
  const parentSide = r.required || r.kind === 'masterDetail' ? '||' : '|o';
  const line = r.kind === 'masterDetail' ? '--' : '..';
  const label = r.polymorphic ? `${r.field} (polymorphic)` : r.field;
  return `  ${word(r.to)} ${parentSide}${line}o{ ${word(r.from)} : "${quote(label)}"`;
}

export function toMermaid(index: ModelIndex, objectNames: string[], relationships: Relationship[], opts: MermaidOptions = {}): string {
  const mode = opts.fields ?? 'keys';
  const cap = opts.maxFieldsPerObject ?? 25;
  const lines = ['erDiagram'];
  for (const name of objectNames) {
    const o = index.object(name);
    const title =
      opts.showSharing !== false && !o.stub && o.sharing.internal.level !== 'Unknown'
        ? `${o.apiName} (OWD ${o.sharing.internal.level}${o.sharing.internal.status === 'conflict' ? ', conflicting evidence' : ''})`
        : o.stub
          ? `${o.apiName} (not loaded)`
          : o.apiName;
    const head = `  ${word(o.apiName)}["${quote(title)}"]`;
    let fields: Field[] = [];
    if (mode === 'all') fields = o.fields;
    else if (mode === 'keys') fields = o.fields.filter((f) => f.apiName === 'Id' || f.apiName === 'Name' || f.referenceTo.length > 0);
    if (fields.length === 0) {
      lines.push(head);
      continue;
    }
    lines.push(`${head} {`);
    for (const f of fields.slice(0, cap)) lines.push(fieldLine(f));
    if (fields.length > cap) lines.push(`    more plus_${fields.length - cap}_more_fields`);
    lines.push('  }');
  }
  for (const r of relationships) lines.push(edgeLine(r));
  return lines.join('\n');
}
