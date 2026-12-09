// pgModeler-inspired self-contained SVG ER diagram exporter with topological layered layout,
// layer bounding boxes, tag color accents, OWD badges, crow's-foot markers, and strict XML escaping.
import { topologicalOrder } from './dependencies.ts';
import type { Field, Relationship, SObject } from './model.ts';
import type { ModelIndex } from './query.ts';

export interface SvgDiagramOptions {
  fields?: 'none' | 'keys' | 'all';
  maxFieldsPerObject?: number;
  showSharing?: boolean;
  showLegend?: boolean;
  theme?: 'light' | 'dark';
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function escapeXml(raw: string): string {
  return raw
    // Characters XML 1.0 cannot carry at all, even escaped.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHex(color: string | undefined, fallback: string): string {
  return color && HEX_COLOR.test(color) ? color : fallback;
}

function visibleFields(o: SObject, mode: 'none' | 'keys' | 'all', cap: number): Field[] {
  if (mode === 'none') return [];
  const base =
    mode === 'all'
      ? o.fields
      : o.fields.filter((f) => f.apiName === 'Id' || f.apiName === 'Name' || f.referenceTo.length > 0);
  return base.slice(0, cap);
}

function fieldBadge(f: Field): string {
  const tags: string[] = [];
  if (f.apiName === 'Id') tags.push('PK');
  if (f.relationshipKind === 'masterDetail') tags.push('MD');
  else if (f.referenceTo.length > 0) tags.push('FK');
  if (f.unique || f.externalId) tags.push('UK');
  return tags.join(',');
}

function defaultHeaderColor(o: SObject, dark: boolean): string {
  if (o.stub) return dark ? '#334155' : '#64748b';
  if (o.kind === 'custom') return '#2563eb';
  if (o.kind === 'customSetting' || o.kind === 'customMetadata') return '#4f46e5';
  if (o.kind === 'platformEvent' || o.kind === 'externalObject') return '#db2777';
  return dark ? '#0f766e' : '#0d9488';
}

interface CardBox {
  name: string;
  obj: SObject;
  fields: Field[];
  totalMatchingFields: number;
  x: number;
  y: number;
  w: number;
  h: number;
  headerColor: string;
}

export function toSvgDiagram(
  index: ModelIndex,
  objectNames: string[],
  relationships: Relationship[],
  opts: SvgDiagramOptions = {},
): string {
  const mode = opts.fields ?? 'keys';
  const cap = Math.max(1, opts.maxFieldsPerObject ?? 18);
  const showSharing = opts.showSharing ?? true;
  const showLegend = opts.showLegend ?? true;
  const dark = opts.theme === 'dark';

  const palette = dark
    ? {
        bg: '#0f172a',
        cardBg: '#1e293b',
        cardBorder: '#334155',
        text: '#f1f5f9',
        muted: '#94a3b8',
        edge: '#94a3b8',
        edgeMd: '#60a5fa',
        pillBg: '#0f172a',
        warnBg: '#78350f',
        warnText: '#fde68a',
      }
    : {
        bg: '#f8fafc',
        cardBg: '#ffffff',
        cardBorder: '#cbd5e1',
        text: '#0f172a',
        muted: '#475569',
        edge: '#64748b',
        edgeMd: '#1d4ed8',
        pillBg: '#ffffff',
        warnBg: '#fef3c7',
        warnText: '#92400e',
      };

  const CARD_W = 290;
  const HEADER_H = showSharing ? 46 : 34;
  const ROW_H = 19;
  const H_GAP = 72;
  const V_GAP = 64;
  const MARGIN = 44;
  const MAX_COLS = 4;

  const uniqueNames = [...new Set(objectNames.map((n) => index.object(n).apiName))];
  const topo = uniqueNames.length > 0 ? topologicalOrder(index, { objects: uniqueNames, includeStubs: true }) : { levels: [], ordered: [], cycles: [] };

  // Build visual rows from topological levels, wrapping wide tiers to MAX_COLS.
  const rows: string[][] = [];
  const placed = new Set<string>();
  for (const level of topo.levels) {
    for (let i = 0; i < level.length; i += MAX_COLS) {
      const slice = level.slice(i, i + MAX_COLS);
      rows.push(slice);
      for (const n of slice) placed.add(n);
    }
  }
  const leftovers = topo.ordered.filter((n) => !placed.has(n));
  for (let i = 0; i < leftovers.length; i += MAX_COLS) {
    rows.push(leftovers.slice(i, i + MAX_COLS));
  }

  const tags = index.model.annotations?.tags ?? [];
  const cards = new Map<string, CardBox>();

  let curY = MARGIN;
  let maxRight = MARGIN + CARD_W;
  for (const row of rows) {
    let curX = MARGIN;
    let rowMaxH = 0;
    for (const name of row) {
      const obj = index.object(name);
      const matching =
        mode === 'none'
          ? []
          : mode === 'all'
            ? obj.fields
            : obj.fields.filter((f) => f.apiName === 'Id' || f.apiName === 'Name' || f.referenceTo.length > 0);
      const shown = visibleFields(obj, mode, cap);
      const extraLine = matching.length > shown.length ? 1 : 0;
      const bodyRows = shown.length + extraLine;
      const h = HEADER_H + (bodyRows > 0 ? bodyRows * ROW_H + 12 : 8);

      const matchedTag = tags.find((t) => t.objects.includes(name));
      const headerColor = matchedTag ? safeHex(matchedTag.color, defaultHeaderColor(obj, dark)) : defaultHeaderColor(obj, dark);

      cards.set(name, {
        name,
        obj,
        fields: shown,
        totalMatchingFields: matching.length,
        x: curX,
        y: curY,
        w: CARD_W,
        h,
        headerColor,
      });
      if (curX + CARD_W > maxRight) maxRight = curX + CARD_W;
      if (h > rowMaxH) rowMaxH = h;
      curX += CARD_W + H_GAP;
    }
    curY += rowMaxH + V_GAP;
  }

  const legendH = showLegend ? 44 : 0;
  const width = Math.max(480, maxRight + MARGIN);
  const height = Math.max(220, (rows.length > 0 ? curY - V_GAP + MARGIN : 140) + legendH);

  const out: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Salesforce Data Model ER Diagram">`,
    `  <defs>`,
    `    <marker id="crow-lookup" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="10" markerHeight="10" orient="auto-start-reverse">`,
    `      <path d="M 1 1 L 11 6 L 1 11 M 1 6 L 11 6" fill="none" stroke="${palette.edge}" stroke-width="1.5"/>`,
    `    </marker>`,
    `    <marker id="crow-md" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="10" markerHeight="10" orient="auto-start-reverse">`,
    `      <path d="M 1 1 L 11 6 L 1 11 M 1 6 L 11 6" fill="none" stroke="${palette.edgeMd}" stroke-width="1.8"/>`,
    `    </marker>`,
    `  </defs>`,
    `  <rect width="100%" height="100%" fill="${palette.bg}"/>`,
  ];

  // Layer bounding boxes behind cards
  for (const layer of index.model.annotations?.layers ?? []) {
    const members = layer.objects.map((n) => cards.get(n)).filter((c): c is CardBox => c !== undefined);
    if (members.length === 0) continue;
    const minX = Math.min(...members.map((m) => m.x)) - 16;
    const minY = Math.min(...members.map((m) => m.y)) - 26;
    const maxX = Math.max(...members.map((m) => m.x + m.w)) + 16;
    const maxY = Math.max(...members.map((m) => m.y + m.h)) + 14;
    const lColor = safeHex(layer.color, '#64748b');
    out.push(
      `  <g class="layer">`,
      `    <rect x="${minX}" y="${minY}" width="${maxX - minX}" height="${maxY - minY}" rx="12" fill="${lColor}" fill-opacity="0.06" stroke="${lColor}" stroke-width="1.5" stroke-dasharray="6 4"/>`,
      `    <text x="${minX + 10}" y="${minY + 17}" font-family="system-ui,sans-serif" font-size="12" font-weight="700" fill="${lColor}">${escapeXml(layer.name)}</text>`,
      `  </g>`,
    );
  }

  // Edges (drawn before cards so card borders overlap cleanly)
  const edgeIndexMap = new Map<string, number>();
  for (const r of relationships) {
    const parent = cards.get(r.to);
    const child = cards.get(r.from);
    if (!parent || !child) continue;

    const pairKey = [r.to, r.from].sort().join('|');
    const offsetIdx = edgeIndexMap.get(pairKey) ?? 0;
    edgeIndexMap.set(pairKey, offsetIdx + 1);
    const laneOffset = (offsetIdx % 4) * 14 - 14;

    const isMd = r.kind === 'masterDetail';
    const stroke = isMd ? palette.edgeMd : palette.edge;
    const dash = isMd ? '' : ' stroke-dasharray="5 4"';
    const marker = isMd ? 'url(#crow-md)' : 'url(#crow-lookup)';

    if (parent.name === child.name) {
      const sx = parent.x + parent.w;
      const sy = parent.y + 24;
      const ex = parent.x + parent.w;
      const ey = parent.y + parent.h - 14;
      const cx = sx + 48 + Math.abs(laneOffset);
      out.push(
        `  <g class="edge">`,
        `    <path d="M ${sx} ${sy} C ${cx} ${sy}, ${cx} ${ey}, ${ex} ${ey}" fill="none" stroke="${stroke}" stroke-width="1.5"${dash} marker-end="${marker}"/>`,
        `    <text x="${cx + 4}" y="${Math.round((sy + ey) / 2)}" font-family="monospace" font-size="10" fill="${palette.muted}">${escapeXml(r.field)}</text>`,
        `  </g>`,
      );
      continue;
    }

    const parentCenterY = parent.y + parent.h / 2;
    const childCenterY = child.y + child.h / 2;
    const x1 = parent.x + parent.w / 2 + laneOffset;
    const x2 = child.x + child.w / 2 + laneOffset;
    let y1: number;
    let y2: number;
    let c1y: number;
    let c2y: number;
    if (parentCenterY <= childCenterY) {
      y1 = parent.y + parent.h;
      y2 = child.y;
      const mid = (y1 + y2) / 2;
      c1y = mid;
      c2y = mid;
    } else {
      y1 = parent.y;
      y2 = child.y + child.h;
      const mid = (y1 + y2) / 2;
      c1y = mid;
      c2y = mid;
    }

    const lx = Math.round((x1 + x2) / 2);
    const ly = Math.round((y1 + y2) / 2);
    const labelText = r.polymorphic ? `${r.field}*` : r.field;

    out.push(
      `  <g class="edge">`,
      `    <path d="M ${x1} ${y1} C ${x1} ${c1y}, ${x2} ${c2y}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${isMd ? '2' : '1.5'}"${dash} marker-end="${marker}"/>`,
      `    <rect x="${lx - Math.min(70, labelText.length * 3 + 6)}" y="${ly - 9}" width="${Math.min(140, labelText.length * 6 + 12)}" height="16" rx="4" fill="${palette.pillBg}" fill-opacity="0.9"/>`,
      `    <text x="${lx}" y="${ly + 3}" text-anchor="middle" font-family="monospace" font-size="10" fill="${palette.muted}">${escapeXml(labelText)}</text>`,
      `  </g>`,
    );
  }

  // Entity cards
  for (const card of cards.values()) {
    const { obj, x, y, w, h, headerColor } = card;
    const isConflict = obj.sharing.internal.status === 'conflict';
    const owdText = obj.stub
      ? 'not loaded'
      : `OWD ${obj.sharing.internal.level}${isConflict ? ' (conflict)' : ''}`;

    out.push(
      `  <g class="entity">`,
      `    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${palette.cardBg}" stroke="${palette.cardBorder}" stroke-width="1.5"/>`,
      `    <path d="M ${x} ${y + 8} Q ${x} ${y} ${x + 8} ${y} L ${x + w - 8} ${y} Q ${x + w} ${y} ${x + w} ${y + 8} L ${x + w} ${y + HEADER_H} L ${x} ${y + HEADER_H} Z" fill="${headerColor}"/>`,
      `    <text x="${x + 12}" y="${y + 21}" font-family="system-ui,sans-serif" font-size="13" font-weight="700" fill="#ffffff">${escapeXml(obj.apiName)}</text>`,
    );

    if (showSharing) {
      const subFill = isConflict ? palette.warnText : '#e2e8f0';
      if (isConflict) {
        out.push(
          `    <rect x="${x + 10}" y="${y + 26}" width="${Math.min(w - 20, owdText.length * 6 + 12)}" height="15" rx="4" fill="${palette.warnBg}"/>`,
        );
      }
      out.push(
        `    <text x="${x + 14}" y="${y + 37}" font-family="system-ui,sans-serif" font-size="10" font-weight="600" fill="${subFill}">${escapeXml(owdText)}</text>`,
      );
    }

    let rowY = y + HEADER_H + 16;
    for (const f of card.fields) {
      const badge = fieldBadge(f);
      const label = `${f.apiName}: ${f.type}${f.required && f.apiName !== 'Id' ? '*' : ''}`;
      out.push(
        `    <text x="${x + 12}" y="${rowY}" font-family="monospace" font-size="11" fill="${palette.text}">${escapeXml(label.slice(0, 34))}</text>`,
      );
      if (badge) {
        out.push(
          `    <text x="${x + w - 10}" y="${rowY}" text-anchor="end" font-family="monospace" font-size="10" font-weight="700" fill="${palette.muted}">${escapeXml(badge)}</text>`,
        );
      }
      rowY += ROW_H;
    }

    if (card.totalMatchingFields > card.fields.length) {
      out.push(
        `    <text x="${x + 12}" y="${rowY}" font-family="system-ui,sans-serif" font-size="10" font-style="italic" fill="${palette.muted}">+${card.totalMatchingFields - card.fields.length} more field(s)</text>`,
      );
    }

    out.push(`  </g>`);
  }

  if (showLegend) {
    const ly = height - 22;
    out.push(
      `  <g class="legend">`,
      `    <line x1="${MARGIN}" y1="${ly}" x2="${MARGIN + 28}" y2="${ly}" stroke="${palette.edgeMd}" stroke-width="2"/>`,
      `    <text x="${MARGIN + 34}" y="${ly + 4}" font-family="system-ui,sans-serif" font-size="11" fill="${palette.muted}">Master-Detail</text>`,
      `    <line x1="${MARGIN + 130}" y1="${ly}" x2="${MARGIN + 158}" y2="${ly}" stroke="${palette.edge}" stroke-width="1.5" stroke-dasharray="5 4"/>`,
      `    <text x="${MARGIN + 164}" y="${ly + 4}" font-family="system-ui,sans-serif" font-size="11" fill="${palette.muted}">Lookup (* polymorphic)</text>`,
      `  </g>`,
    );
  }

  out.push(`</svg>`);
  return out.join('\n') + '\n';
}
