// pgModeler-inspired model annotations: Layers, color-coded Tags, and Textbox Notes.
// Stored on OrgModel.annotations and persisted in snapshots without touching Salesforce.
import type { ModelAnnotations, ModelLayer, ModelNote, ModelTag, OrgModel } from './model.ts';
import type { ModelIndex } from './query.ts';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function validateHexColor(raw: string): string {
  const trimmed = raw.trim();
  if (!HEX_COLOR.test(trimmed)) {
    throw new Error(`Invalid hex color "${raw}". Expected #RRGGBB (e.g. "#2563eb").`);
  }
  return trimmed.toLowerCase();
}

export function ensureAnnotations(model: OrgModel): ModelAnnotations {
  if (!model.annotations) {
    model.annotations = { layers: [], tags: [], notes: [] };
  }
  return model.annotations;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function resolveObjects(index: ModelIndex, objects: string[]): string[] {
  return uniqueSorted(objects.map((name) => index.object(name).apiName));
}

export function objectsInLayer(model: OrgModel, layerName: string): Set<string> {
  const layers = model.annotations?.layers ?? [];
  const lower = layerName.trim().toLowerCase();
  const found = layers.find((l) => l.name.toLowerCase() === lower);
  if (!found) {
    const names = layers.map((l) => l.name).join(', ') || 'none';
    throw new Error(`No layer named "${layerName}" in this model. Available layers: ${names}.`);
  }
  return new Set(found.objects);
}

export function objectsWithTag(model: OrgModel, tagName: string): Set<string> {
  const tags = model.annotations?.tags ?? [];
  const lower = tagName.trim().toLowerCase();
  const found = tags.find((t) => t.name.toLowerCase() === lower);
  if (!found) {
    const names = tags.map((t) => t.name).join(', ') || 'none';
    throw new Error(`No tag named "${tagName}" in this model. Available tags: ${names}.`);
  }
  return new Set(found.objects);
}

function mergeMembers(
  current: string[],
  incoming: string[] | undefined,
  mode: 'replace' | 'add' | 'remove',
): string[] {
  if (!incoming) return current;
  if (mode === 'replace') return uniqueSorted(incoming);
  if (mode === 'add') return uniqueSorted([...current, ...incoming]);
  const removeSet = new Set(incoming);
  return current.filter((o) => !removeSet.has(o));
}

export function upsertLayer(
  index: ModelIndex,
  input: {
    name: string;
    description?: string;
    color?: string;
    objects?: string[];
    mode?: 'replace' | 'add' | 'remove';
  },
): ModelLayer {
  const name = input.name.trim();
  if (!name) throw new Error('Layer name must not be empty.');
  const color = input.color !== undefined ? validateHexColor(input.color) : undefined;
  const resolved = input.objects !== undefined ? resolveObjects(index, input.objects) : undefined;
  const mode = input.mode ?? 'replace';

  const ann = ensureAnnotations(index.model);
  const existing = ann.layers.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    // A rename that only changes case must carry the notes attached to the layer along.
    for (const note of ann.notes) if (note.layer === existing.name) note.layer = name;
    existing.name = name;
    if (input.description !== undefined) existing.description = input.description;
    if (color !== undefined) existing.color = color;
    existing.objects = mergeMembers(existing.objects, resolved, mode);
    ann.layers.sort((a, b) => a.name.localeCompare(b.name));
    return existing;
  }

  if (mode === 'remove') {
    throw new Error(`Cannot remove objects from unknown layer "${name}".`);
  }
  const created: ModelLayer = {
    name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(color !== undefined ? { color } : {}),
    objects: resolved ?? [],
  };
  ann.layers.push(created);
  ann.layers.sort((a, b) => a.name.localeCompare(b.name));
  return created;
}

export function deleteLayer(model: OrgModel, name: string): boolean {
  const ann = model.annotations;
  if (!ann) return false;
  const lower = name.trim().toLowerCase();
  const before = ann.layers.length;
  ann.layers = ann.layers.filter((l) => l.name.toLowerCase() !== lower);
  // Notes outlive the layer but must not keep pointing at one that no longer exists.
  for (const note of ann.notes) if (note.layer?.toLowerCase() === lower) delete note.layer;
  return ann.layers.length < before;
}

export function upsertTag(
  index: ModelIndex,
  input: {
    name: string;
    color?: string;
    description?: string;
    objects?: string[];
    mode?: 'replace' | 'add' | 'remove';
  },
): ModelTag {
  const name = input.name.trim();
  if (!name) throw new Error('Tag name must not be empty.');
  const color = input.color !== undefined ? validateHexColor(input.color) : undefined;
  const resolved = input.objects !== undefined ? resolveObjects(index, input.objects) : undefined;
  const mode = input.mode ?? 'replace';

  const ann = ensureAnnotations(index.model);
  const existing = ann.tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    existing.name = name;
    if (color !== undefined) existing.color = color;
    if (input.description !== undefined) existing.description = input.description;
    existing.objects = mergeMembers(existing.objects, resolved, mode);
    ann.tags.sort((a, b) => a.name.localeCompare(b.name));
    return existing;
  }

  if (mode === 'remove') {
    throw new Error(`Cannot remove objects from unknown tag "${name}".`);
  }
  const created: ModelTag = {
    name,
    color: color ?? '#2563eb',
    ...(input.description !== undefined ? { description: input.description } : {}),
    objects: resolved ?? [],
  };
  ann.tags.push(created);
  ann.tags.sort((a, b) => a.name.localeCompare(b.name));
  return created;
}

export function deleteTag(model: OrgModel, name: string): boolean {
  const ann = model.annotations;
  if (!ann) return false;
  const lower = name.trim().toLowerCase();
  const before = ann.tags.length;
  ann.tags = ann.tags.filter((t) => t.name.toLowerCase() !== lower);
  return ann.tags.length < before;
}

export function addNote(
  index: ModelIndex,
  input: {
    id?: string;
    title?: string;
    body: string;
    targetObject?: string;
    layer?: string;
  },
): ModelNote {
  const body = input.body.trim();
  if (!body) throw new Error('Note body must not be empty.');

  const ann = ensureAnnotations(index.model);
  const targetObject = input.targetObject ? index.object(input.targetObject).apiName : undefined;
  let layerName: string | undefined;
  if (input.layer) {
    const found = ann.layers.find((l) => l.name.toLowerCase() === input.layer!.trim().toLowerCase());
    if (!found) {
      throw new Error(`Cannot attach note to unknown layer "${input.layer}".`);
    }
    layerName = found.name;
  }

  let id = input.id?.trim();
  if (id) {
    if (ann.notes.some((n) => n.id === id)) {
      throw new Error(`A note with id "${id}" already exists.`);
    }
  } else {
    const used = new Set(ann.notes.map((n) => n.id));
    let n = ann.notes.length + 1;
    while (used.has(`note-${n}`)) n++;
    id = `note-${n}`;
  }

  const note: ModelNote = {
    id,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    body,
    ...(targetObject ? { targetObject } : {}),
    ...(layerName ? { layer: layerName } : {}),
    createdAt: new Date().toISOString(),
  };
  ann.notes.push(note);
  return note;
}

export function deleteNote(model: OrgModel, id: string): boolean {
  const ann = model.annotations;
  if (!ann) return false;
  const before = ann.notes.length;
  const wanted = id.trim();
  ann.notes = ann.notes.filter((n) => n.id !== wanted);
  return ann.notes.length < before;
}

const SALES_OBJECTS = new Set([
  'Account', 'Contact', 'Lead', 'Opportunity', 'OpportunityLineItem',
  'Campaign', 'CampaignMember', 'Product2', 'Pricebook2', 'PricebookEntry',
  'Order', 'OrderItem', 'Quote', 'QuoteLineItem', 'Asset', 'Contract',
]);
const SERVICE_ACTIVITY_OBJECTS = new Set([
  'Case', 'Task', 'Event', 'Solution', 'Entitlement', 'ServiceContract',
]);
const IDENTITY_OBJECTS = new Set([
  'User', 'Profile', 'Group', 'UserRole', 'PermissionSet', 'Organization',
]);

const LAYER_COLORS: Record<string, string> = {
  'Standard Sales': '#2563eb',
  'Standard Service & Activity': '#0d9488',
  'Identity & Org': '#7c3aed',
  'Custom Objects': '#d97706',
  'Configuration & Metadata': '#4f46e5',
  'Events & External': '#db2777',
  'System Objects': '#64748b',
  'Standard Other': '#475569',
};

const PACKAGE_PALETTE = ['#0284c7', '#9333ea', '#059669', '#ea580c', '#e11d48'];

export function autoSuggestLayers(index: ModelIndex, opts: { apply?: boolean } = {}): ModelLayer[] {
  const buckets = new Map<string, string[]>();
  const addTo = (layer: string, apiName: string) => {
    const list = buckets.get(layer);
    if (list) list.push(apiName);
    else buckets.set(layer, [apiName]);
  };

  for (const o of index.model.objects) {
    if (o.stub) continue;
    if (o.kind === 'system') {
      addTo('System Objects', o.apiName);
    } else if (o.namespace) {
      addTo(`Package: ${o.namespace}`, o.apiName);
    } else if (o.kind === 'customSetting' || o.kind === 'customMetadata') {
      addTo('Configuration & Metadata', o.apiName);
    } else if (o.kind === 'platformEvent' || o.kind === 'externalObject' || o.kind === 'bigObject') {
      addTo('Events & External', o.apiName);
    } else if (o.kind === 'custom') {
      addTo('Custom Objects', o.apiName);
    } else if (SALES_OBJECTS.has(o.apiName)) {
      addTo('Standard Sales', o.apiName);
    } else if (SERVICE_ACTIVITY_OBJECTS.has(o.apiName)) {
      addTo('Standard Service & Activity', o.apiName);
    } else if (IDENTITY_OBJECTS.has(o.apiName)) {
      addTo('Identity & Org', o.apiName);
    } else {
      addTo('Standard Other', o.apiName);
    }
  }

  let pkgColorIdx = 0;
  const suggested: ModelLayer[] = [...buckets.entries()]
    .map(([name, objs]) => ({
      name,
      color: LAYER_COLORS[name] ?? PACKAGE_PALETTE[pkgColorIdx++ % PACKAGE_PALETTE.length]!,
      description: `Auto-grouped ${objs.length} object(s).`,
      objects: uniqueSorted(objs),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (opts.apply) {
    const ann = ensureAnnotations(index.model);
    const byName = new Map(ann.layers.map((l) => [l.name.toLowerCase(), l]));
    for (const layer of suggested) {
      // Re-running refreshes membership; a description or colour the user set on a layer of the
      // same name is kept. Copies are stored so the returned suggestions do not alias the model.
      const existing = byName.get(layer.name.toLowerCase());
      byName.set(layer.name.toLowerCase(), {
        ...layer,
        ...(existing?.description !== undefined ? { description: existing.description } : {}),
        ...(existing?.color !== undefined ? { color: existing.color } : {}),
        objects: [...layer.objects],
      });
    }
    ann.layers = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  return suggested;
}
