import type { ZodError } from "zod";
import type { Graph, GraphNode } from "../../shared/graph";
import { newId } from "../../shared/ids";
import { MAP_LIMITS } from "../../shared/nodes/map";
import { GROUP_CHILD_TYPE_IDS, NODE_TYPES, isNodeTypeId, type NodeTypeId } from "../../shared/nodes/registry";
import { xpForCR } from "../../shared/nodes/statblock";

// How the MCP tools read and write node data. Agents send partial data, which is laid over the
// type's defaults (or the stored node) one top-level field at a time, and a map's cells travel as
// rows of characters instead of one long array of numbers.

/** A mistake in what the agent asked for; its message is the tool's answer. */
export class ToolError extends Error {}

type Data = Record<string, unknown>;

export function isObject(v: unknown): v is Data {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface GroupData {
  name: string;
  nodes: GraphNode[];
}

export function childrenOf(node: GraphNode): GraphNode[] {
  return (node.data as GroupData).nodes;
}

// --- Maps: cells as a grid of characters ---

// Index is the cell value: "." is empty, then palette entries 1-32 (MAP_LIMITS.maxPalette).
const GRID_CHARS = ".123456789abcdefghijklmnopqrstuvw";

export const GRID_NOTE =
  '`grid` is the map\'s cells: an array of `rows` strings, each `cols` characters long, where "." is an empty cell and "1"-"9" then "a"-"w" are palette entries 1-32 ("1" is palette[0]). Send `grid` rather than `cells`.';

function encodeMap(data: Data): Data {
  const { cells, ...rest } = data;
  const cols = data.cols;
  if (!Array.isArray(cells) || typeof cols !== "number" || cols < 1 || cells.some((c) => GRID_CHARS[c as number] === undefined)) {
    return data;
  }
  const grid: string[] = [];
  for (let i = 0; i < cells.length; i += cols) {
    grid.push(cells.slice(i, i + cols).map((c) => GRID_CHARS[c as number]).join(""));
  }
  return { ...rest, grid };
}

/** Turns a `grid` in a map patch into `cells`, with `cols` and `rows` taken from its shape. */
function decodeGrid(patch: Data): Data {
  if (!("grid" in patch)) return patch;
  const { grid, ...rest } = patch;
  if (!Array.isArray(grid) || grid.length === 0 || grid.some((row) => typeof row !== "string")) {
    throw new ToolError("grid must be a non-empty array of strings, one per map row");
  }
  const rows = grid as string[];
  const cols = rows[0].length;
  const cells: number[] = [];
  rows.forEach((row, r) => {
    if (row.length !== cols) throw new ToolError(`grid row ${r} has ${row.length} characters; every row must have ${cols}`);
    for (const ch of row) {
      const value = GRID_CHARS.indexOf(ch);
      if (value === -1) throw new ToolError(`grid row ${r} has "${ch}"; use "." for empty and 1-9, a-w for palette entries`);
      cells.push(value);
    }
  });
  for (const [key, size] of [["cols", cols], ["rows", rows.length]] as const) {
    if (rest[key] !== undefined && rest[key] !== size) throw new ToolError(`${key} is ${String(rest[key])} but the grid has ${size}`);
  }
  return { ...rest, cols, rows: rows.length, cells };
}

/** After a change of size without new cells, keeps what was painted in the part that still exists. */
function fitMapCells(merged: Data, base: Data): void {
  const { cols, rows } = merged;
  const validSize = (n: unknown, max: number): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max;
  if (!validSize(cols, MAP_LIMITS.maxCols) || !validSize(rows, MAP_LIMITS.maxRows)) return; // the schema reports it
  const old = base.cells;
  const oldCols = base.cols;
  if (!Array.isArray(old) || typeof oldCols !== "number" || old.length === cols * rows) return;
  const cells = new Array<number>(cols * rows).fill(0);
  const oldRows = Math.floor(old.length / oldCols);
  for (let r = 0; r < Math.min(rows, oldRows); r++) {
    for (let c = 0; c < Math.min(cols, oldCols); c++) cells[r * cols + c] = old[r * oldCols + c] as number;
  }
  merged.cells = cells;
}

// --- Reading ---

function encodeData(type: NodeTypeId, data: unknown): unknown {
  if (!isObject(data)) return data;
  if (type === "map") return encodeMap(data);
  if (type === "group") return { ...data, nodes: childrenOf({ data } as GraphNode).map(viewOf) };
  return data;
}

export function titleOf(node: GraphNode): string {
  try {
    return (NODE_TYPES[node.type].titleOf as (data: unknown) => string)(node.data);
  } catch {
    return NODE_TYPES[node.type].label;
  }
}

/** A node as the tools return it in full. */
export function viewOf(node: GraphNode): Data {
  return { id: node.id, type: node.type, title: titleOf(node), x: node.x, y: node.y, data: encodeData(node.type, node.data) };
}

/** A node without its data; a group still lists what it holds. */
export function outlineOf(node: GraphNode): Data {
  const outline: Data = { id: node.id, type: node.type, title: titleOf(node), x: node.x, y: node.y };
  if (node.type === "group") outline.nodes = childrenOf(node).map(outlineOf);
  return outline;
}

/** The default data of a type, as the tools would return it. */
export function defaultView(type: NodeTypeId): unknown {
  return encodeData(type, NODE_TYPES[type].defaultData());
}

// --- Writing ---

/** Lays a partial `patch` over `base`, one top-level field at a time, with each type's conveniences. */
export function mergeData(type: NodeTypeId, base: Data, patch: unknown): Data {
  if (!isObject(patch)) throw new ToolError("data must be an object");
  if (type === "group") {
    const extra = Object.keys(patch).filter((k) => k !== "name");
    if (extra.length > 0) {
      throw new ToolError(
        "Only a group's name can be updated here. Change what it holds with create_nodes (group_id), update_nodes on a child, move_nodes or delete_nodes",
      );
    }
    return { ...base, ...patch };
  }
  if (type === "map") {
    const decoded = decodeGrid(patch);
    const merged = { ...base, ...decoded };
    if (!("cells" in decoded)) fitMapCells(merged, base);
    return merged;
  }
  const merged = { ...base, ...patch };
  if (type === "custom" && Array.isArray(merged.fields)) {
    // Values follow the field list: gone fields lose theirs, new ones start empty.
    const given = isObject(patch.values) ? patch.values : isObject(base.values) ? base.values : {};
    const values: Data = {};
    for (const field of merged.fields) {
      if (!isObject(field) || typeof field.key !== "string") continue;
      values[field.key] = field.key in given ? given[field.key] : field.kind === "text" ? "" : null;
    }
    if (isObject(patch.values)) for (const [k, v] of Object.entries(patch.values)) values[k] ??= v; // unknown keys reach the schema
    merged.values = values;
  }
  if (type === "statblock" && typeof patch.challengeRating === "string" && !("xp" in patch)) {
    merged.xp = xpForCR(patch.challengeRating);
  }
  if (type === "event" && Array.isArray(merged.checks)) {
    merged.checks = merged.checks.map((check) => (isObject(check) && !check.id ? { ...check, id: newId() } : check));
  }
  return merged;
}

export interface NodeSpec {
  type: string;
  x?: number;
  y?: number;
  data?: unknown;
}

/** A new node from an agent's spec: fresh id, the type's defaults under the given data. */
export function buildNode(spec: NodeSpec, slot: { x: number; y: number }, inGroup: boolean): GraphNode {
  if (!isNodeTypeId(spec.type)) throw new ToolError(`Unknown node type "${spec.type}"`);
  if (inGroup && !(GROUP_CHILD_TYPE_IDS as readonly string[]).includes(spec.type)) {
    throw new ToolError("A group cannot hold another group");
  }
  const position = { x: spec.x ?? slot.x, y: spec.y ?? slot.y };
  if (spec.type === "group") {
    const data = spec.data ?? {};
    if (!isObject(data)) throw new ToolError("data must be an object");
    if (data.nodes !== undefined && !Array.isArray(data.nodes)) throw new ToolError("A group's nodes must be an array");
    const specs = (data.nodes ?? []) as unknown[];
    const slots = freeSlots([], specs.length);
    const nodes = specs.map((child, i) => {
      if (!isObject(child) || typeof child.type !== "string") throw new ToolError("Each node in a group needs a type");
      return buildNode(child as unknown as NodeSpec, slots[i], true);
    });
    return { id: newId(), type: "group", ...position, data: { name: data.name ?? "", nodes } };
  }
  const base = NODE_TYPES[spec.type].defaultData() as Data;
  return { id: newId(), type: spec.type, ...position, data: mergeData(spec.type, base, spec.data ?? {}) };
}

// Wider than the largest card (210 x 210), so placed nodes never touch.
const SLOT = 260;
const SLOTS_PER_ROW = 5;

/** Positions for `count` new items: a row under everything already there, wrapping every few. */
export function freeSlots(existing: { x: number; y: number }[], count: number, slot = SLOT): { x: number; y: number }[] {
  const left = existing.length > 0 ? Math.min(...existing.map((n) => n.x)) : 0;
  const top = existing.length > 0 ? Math.max(...existing.map((n) => n.y)) + slot : 0;
  return Array.from({ length: count }, (_, i) => ({
    x: left + (i % SLOTS_PER_ROW) * slot,
    y: top + Math.floor(i / SLOTS_PER_ROW) * slot,
  }));
}

export interface Located {
  node: GraphNode;
  /** The array holding it: the scene's nodes or a group's. */
  list: GraphNode[];
  /** The group it sits in, or null at scene level. */
  group: GraphNode | null;
}

export function locate(graph: Graph, id: string): Located | null {
  for (const node of graph.nodes) {
    if (node.id === id) return { node, list: graph.nodes, group: null };
    if (node.type !== "group") continue;
    const list = childrenOf(node);
    const child = list.find((c) => c.id === id);
    if (child) return { node: child, list, group: node };
  }
  return null;
}

export function requireNode(graph: Graph, id: string): Located {
  const found = locate(graph, id);
  if (!found) throw new ToolError(`No node ${id} in this scene`);
  return found;
}

export function requireGroup(graph: Graph, id: string): GraphNode {
  const group = graph.nodes.find((n) => n.id === id);
  if (!group || group.type !== "group") throw new ToolError(`No group ${id} in this scene`);
  return group;
}

/** Schema issues with the node they belong to named, instead of its index in the scene. */
export function describeIssues(error: ZodError, graph: Graph): string {
  const lines = error.issues.slice(0, 12).map((issue) => {
    const path: PropertyKey[] = [...issue.path];
    let where = "";
    let nodes: GraphNode[] | undefined = graph.nodes;
    // Paths read nodes[i].data…, and inside a group nodes[i].data.nodes[j].data…
    for (;;) {
      const [key, index] = path;
      const node = key === "nodes" && typeof index === "number" ? nodes?.[index] : undefined;
      if (!node) break;
      where = `${node.type} ${node.id}`;
      path.splice(0, 2);
      const inner: unknown = isObject(node.data) ? node.data.nodes : undefined;
      if (node.type !== "group" || path[0] !== "data" || path[1] !== "nodes" || !Array.isArray(inner)) break;
      nodes = inner as GraphNode[];
      path.shift();
    }
    const field = path.join(".");
    return `${where ? `${where}: ` : ""}${field ? `${field}: ` : ""}${issue.message}`;
  });
  if (error.issues.length > lines.length) lines.push(`…and ${error.issues.length - lines.length} more`);
  return lines.join("\n");
}
