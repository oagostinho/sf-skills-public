// pgModeler-inspired Dependencies, References, impact analysis, and Kahn topological ordering.
import type { Relationship, RelationshipKind } from './model.ts';
import type { ModelIndex } from './query.ts';
import { isAuditRelationship } from './query.ts';

export interface DependencyEdgeSummary {
  field: string;
  kind: RelationshipKind;
  required: boolean;
  cascadeDelete: boolean;
  polymorphic: boolean;
  relationshipName: string | null;
  childRelationshipName: string | null;
}

export interface DirectDependency {
  object: string;
  edges: DependencyEdgeSummary[];
}

export interface IndirectDependency {
  object: string;
  depth: number;
  viaPath: string[];
}

export interface DirectReference {
  object: string;
  edges: DependencyEdgeSummary[];
  cascadeDelete: boolean;
  inheritsSharing: boolean;
}

export interface IndirectReference {
  object: string;
  depth: number;
  viaPath: string[];
  cascadeDeleteChain: boolean;
  sharingInheritanceChain: boolean;
}

export interface DependencyAnalysis {
  object: string;
  dependencies: {
    direct: DirectDependency[];
    indirect: IndirectDependency[];
  };
  references: {
    direct: DirectReference[];
    indirect: IndirectReference[];
  };
  impact: {
    directDependencies: number;
    indirectDependencies: number;
    directReferences: number;
    indirectReferences: number;
    cascadeDeleteTargets: string[];
    sharingControlledChildren: string[];
  };
}

export interface DependencyOptions {
  includeIndirect?: boolean;
  maxDepth?: number;
  hideAudit?: boolean;
  kinds?: RelationshipKind[];
}

export interface TopologicalOrderResult {
  /** Parents before children. The members of a cycle share one level. */
  levels: string[][];
  ordered: string[];
  cycles: string[][];
}

function toEdgeSummary(r: Relationship): DependencyEdgeSummary {
  return {
    field: r.field,
    kind: r.kind,
    required: r.required,
    cascadeDelete: r.cascadeDelete,
    polymorphic: r.polymorphic,
    relationshipName: r.relationshipName,
    childRelationshipName: r.childRelationshipName,
  };
}

function makeEdgeFilter(hideAudit: boolean, kinds?: RelationshipKind[]): (r: Relationship) => boolean {
  return (r: Relationship) =>
    !(hideAudit && isAuditRelationship(r)) && (!kinds || kinds.length === 0 || kinds.includes(r.kind));
}

function groupByPeer(edges: Relationship[], peerKey: (r: Relationship) => string): Array<[string, Relationship[]]> {
  const map = new Map<string, Relationship[]>();
  for (const r of edges) {
    const peer = peerKey(r);
    const list = map.get(peer);
    if (list) list.push(r);
    else map.set(peer, [r]);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

export function analyzeDependencies(
  index: ModelIndex,
  objectName: string,
  opts: DependencyOptions = {},
): DependencyAnalysis {
  const target = index.object(objectName).apiName;
  const includeIndirect = opts.includeIndirect ?? true;
  const maxDepth = Math.max(1, Math.min(opts.maxDepth ?? 5, 10));
  const keep = makeEdgeFilter(opts.hideAudit ?? false, opts.kinds);

  const directOut = groupByPeer(
    index.out(target).filter((r) => keep(r) && r.to !== target),
    (r) => r.to,
  ).map(([object, edges]) => ({
    object,
    edges: edges.map(toEdgeSummary),
  }));

  const directIn = groupByPeer(
    index.in(target).filter((r) => keep(r) && r.from !== target),
    (r) => r.from,
  ).map(([object, edges]) => {
    const child = index.object(object);
    return {
      object,
      edges: edges.map(toEdgeSummary),
      cascadeDelete: edges.some((e) => e.cascadeDelete),
      inheritsSharing: child.sharing.controlledBy.includes(target),
    };
  });

  const indirectDeps: IndirectDependency[] = [];
  if (includeIndirect && maxDepth > 1) {
    const visited = new Set<string>([target, ...directOut.map((d) => d.object)]);
    let frontier = directOut.map((d) => ({ node: d.object, path: [target, d.object] }));
    for (let depth = 2; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const cur of frontier) {
        for (const [parent] of groupByPeer(index.out(cur.node).filter(keep), (r) => r.to)) {
          if (visited.has(parent)) continue;
          visited.add(parent);
          const viaPath = [...cur.path, parent];
          indirectDeps.push({ object: parent, depth, viaPath });
          next.push({ node: parent, path: viaPath });
        }
      }
      frontier = next;
    }
    indirectDeps.sort((a, b) => a.depth - b.depth || a.object.localeCompare(b.object));
  }

  // The blast radius is a property of the graph, not of how the listing below happens to walk it:
  // every object reachable through an unbroken chain of cascading (or sharing-inheriting) edges,
  // whatever the depth and whichever other paths also lead there.
  const closure = (follows: (child: string, parent: string, edges: Relationship[]) => boolean): Set<string> => {
    const reached = new Set<string>();
    let frontier = [target];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const parent of frontier) {
        for (const [childName, edges] of groupByPeer(index.in(parent).filter(keep), (r) => r.from)) {
          if (childName === target || reached.has(childName) || !follows(childName, parent, edges)) continue;
          reached.add(childName);
          next.push(childName);
        }
      }
      frontier = next;
    }
    return reached;
  };
  const cascadeTargets = closure((_child, _parent, edges) => edges.some((e) => e.cascadeDelete));
  const sharingChildren = closure((child, parent) => index.object(child).sharing.controlledBy.includes(parent));

  const indirectRefs: IndirectReference[] = [];
  if (includeIndirect && maxDepth > 1) {
    const visited = new Set<string>([target, ...directIn.map((r) => r.object)]);
    let frontier = directIn.map((r) => ({ node: r.object, path: [target, r.object] }));
    for (let depth = 2; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const cur of frontier) {
        for (const [childName] of groupByPeer(index.in(cur.node).filter(keep), (r) => r.from)) {
          if (visited.has(childName)) continue;
          visited.add(childName);
          const cascadeDeleteChain = cascadeTargets.has(childName);
          const sharingInheritanceChain = sharingChildren.has(childName);
          const viaPath = [...cur.path, childName];
          indirectRefs.push({
            object: childName,
            depth,
            viaPath,
            cascadeDeleteChain,
            sharingInheritanceChain,
          });
          next.push({ node: childName, path: viaPath });
        }
      }
      frontier = next;
    }
    indirectRefs.sort((a, b) => a.depth - b.depth || a.object.localeCompare(b.object));
  }

  return {
    object: target,
    dependencies: { direct: directOut, indirect: indirectDeps },
    references: { direct: directIn, indirect: indirectRefs },
    impact: {
      directDependencies: directOut.length,
      indirectDependencies: indirectDeps.length,
      directReferences: directIn.length,
      indirectReferences: indirectRefs.length,
      cascadeDeleteTargets: [...cascadeTargets].sort((a, b) => a.localeCompare(b)),
      sharingControlledChildren: [...sharingChildren].sort((a, b) => a.localeCompare(b)),
    },
  };
}

/** Tarjan strongly connected components on a directed adjacency map; returns SCCs of size >= 2. */
export function findCycles(nodes: Iterable<string>, adj: Map<string, Set<string>>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) {
        cycles.push(scc.sort((a, b) => a.localeCompare(b)));
      }
    }
  };

  for (const node of [...nodes].sort((a, b) => a.localeCompare(b))) {
    if (!indices.has(node)) strongConnect(node);
  }

  return cycles.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

export function topologicalOrder(
  index: ModelIndex,
  opts: { objects?: string[]; kinds?: RelationshipKind[]; hideAudit?: boolean; includeStubs?: boolean } = {},
): TopologicalOrderResult {
  const selected = new Set<string>();
  if (opts.objects && opts.objects.length > 0) {
    for (const name of opts.objects) selected.add(index.object(name).apiName);
  } else {
    for (const o of index.model.objects) {
      if (!o.stub || opts.includeStubs) selected.add(o.apiName);
    }
  }

  const keep = makeEdgeFilter(opts.hideAudit ?? false, opts.kinds);
  const childrenOf = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const name of selected) {
    childrenOf.set(name, new Set());
    inDegree.set(name, 0);
  }

  for (const r of index.model.relationships) {
    if (!keep(r)) continue;
    if (r.from === r.to) continue;
    if (!selected.has(r.from) || !selected.has(r.to)) continue;
    // Parent (r.to) must exist before child (r.from).
    const set = childrenOf.get(r.to)!;
    if (!set.has(r.from)) {
      set.add(r.from);
      inDegree.set(r.from, inDegree.get(r.from)! + 1);
    }
  }

  // Objects in a reference cycle cannot be ordered among themselves, so each cycle is collapsed
  // into one unit that is placed as a whole; everything else keeps a true parent-before-child order.
  const cycles = findCycles(selected, childrenOf);
  const unitOf = new Map<string, string>();
  const members = new Map<string, string[]>();
  for (const cycle of cycles) {
    members.set(cycle[0]!, cycle);
    for (const n of cycle) unitOf.set(n, cycle[0]!);
  }
  for (const n of selected) {
    if (!unitOf.has(n)) {
      unitOf.set(n, n);
      members.set(n, [n]);
    }
  }
  const unitChildren = new Map<string, Set<string>>([...members.keys()].map((u) => [u, new Set<string>()]));
  const unitInDegree = new Map<string, number>([...members.keys()].map((u) => [u, 0]));
  for (const [parent, children] of childrenOf) {
    const pu = unitOf.get(parent)!;
    for (const child of children) {
      const cu = unitOf.get(child)!;
      if (pu === cu || unitChildren.get(pu)!.has(cu)) continue;
      unitChildren.get(pu)!.add(cu);
      unitInDegree.set(cu, unitInDegree.get(cu)! + 1);
    }
  }

  const levels: string[][] = [];
  const ordered: string[] = [];
  let queue = [...members.keys()].filter((u) => unitInDegree.get(u) === 0);
  while (queue.length > 0) {
    const level = queue.flatMap((u) => members.get(u)!).sort((a, b) => a.localeCompare(b));
    levels.push(level);
    ordered.push(...level);
    const nextZero: string[] = [];
    for (const parent of queue) {
      for (const child of unitChildren.get(parent)!) {
        const deg = unitInDegree.get(child)! - 1;
        unitInDegree.set(child, deg);
        if (deg === 0) nextZero.push(child);
      }
    }
    queue = nextZero;
  }

  return { levels, ordered, cycles };
}
