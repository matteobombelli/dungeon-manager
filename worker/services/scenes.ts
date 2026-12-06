import type { Scene } from "../../shared/api";
import { assetIdsIn } from "../../shared/assets";
import type { Graph } from "../../shared/graph";
import type { NodeTypeId } from "../../shared/nodes/registry";
import { getSceneOwned, toScene, type SceneRow } from "../db";
import { now } from "../http";
import { HttpError } from "../router";

// The scene operations behind both the REST routes and the MCP tools. Inputs are already validated.

// D1 rejects a row over 2 MB with a bare error; a node that big is refused up front instead.
const NODE_MAX_BYTES = 1.9 * 1024 * 1024;

// A D1 statement takes at most 100 bind parameters; a guarded save adds two to each statement.
const NODES_PER_INSERT = 14; // 7 columns
const ASSET_IDS_PER_INSERT = 90; // plus scene id and user id

interface NodeRow {
  id: string;
  type: NodeTypeId;
  x: number;
  y: number;
  data: string;
}

/** The scene row comes first: a save landing between the two reads then fails a guard on its updated_at. */
export async function loadScene(db: D1Database, userId: string, id: string): Promise<{ scene: SceneRow; graph: Graph }> {
  const scene = await getSceneOwned(db, id, userId);
  const nodes = await db.prepare("SELECT id, type, x, y, data FROM nodes WHERE scene_id = ? ORDER BY sort").bind(scene.id).all<NodeRow>();
  const graph: Graph = {
    nodes: nodes.results.map((n) => ({ id: n.id, type: n.type, x: n.x, y: n.y, data: JSON.parse(n.data) as unknown })),
  };
  return { scene, graph };
}

export async function updateScene(
  db: D1Database,
  userId: string,
  id: string,
  body: { name?: string; x?: number; y?: number },
): Promise<Scene> {
  const row = await getSceneOwned(db, id, userId);
  const next: SceneRow = { ...row, name: body.name ?? row.name, x: body.x ?? row.x, y: body.y ?? row.y };
  // A rename counts as a change to the scene; a move is the campaign canvas's business and does not.
  if (body.name !== undefined) next.updated_at = Math.max(now(), row.updated_at + 1);
  await db
    .prepare("UPDATE scenes SET name = ?, x = ?, y = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(next.name, next.x, next.y, next.updated_at, next.id, userId)
    .run();
  return toScene(next);
}

export async function deleteScene(db: D1Database, userId: string, id: string): Promise<void> {
  const scene = await getSceneOwned(db, id, userId);
  await db.prepare("DELETE FROM scenes WHERE id = ? AND user_id = ?").bind(scene.id, userId).run();
}

/**
 * Replaces the scene's nodes and its asset references in one batch. With `ifUpdatedAt`, every
 * statement only acts while the scene still carries that timestamp, so a save based on a stale
 * read changes nothing and returns null: the caller reads again and retries.
 */
export async function saveSceneGraph(
  db: D1Database,
  userId: string,
  scene: SceneRow,
  graph: Graph,
  ifUpdatedAt?: number,
): Promise<{ updatedAt: number } | null> {
  const encoder = new TextEncoder();
  const rows = graph.nodes.map((n) => {
    const data = JSON.stringify(n.data);
    if (encoder.encode(data).byteLength > NODE_MAX_BYTES) throw new HttpError(413, "Node too large", { id: n.id });
    return { ...n, data };
  });

  const guarded = ifUpdatedAt !== undefined;
  const guardSql = "EXISTS (SELECT 1 FROM scenes WHERE id = ? AND updated_at = ?)";
  const guardBinds = guarded ? [scene.id, ifUpdatedAt] : [];
  const andGuard = guarded ? ` AND ${guardSql}` : "";

  const statements = [db.prepare(`DELETE FROM nodes WHERE scene_id = ?${andGuard}`).bind(scene.id, ...guardBinds)];
  for (let i = 0; i < rows.length; i += NODES_PER_INSERT) {
    const slice = rows.slice(i, i + NODES_PER_INSERT);
    const values = `VALUES ${slice.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}`;
    statements.push(
      db
        .prepare(
          `INSERT INTO nodes (scene_id, id, type, x, y, data, sort) ${guarded ? `SELECT * FROM (${values}) WHERE ${guardSql}` : values}`,
        )
        .bind(...slice.flatMap((n, j) => [scene.id, n.id, n.type, n.x, n.y, n.data, i + j]), ...guardBinds),
    );
  }
  // The scene's asset references are rewritten with it; only ids that are this user's assets count.
  const assetIds = [...assetIdsIn(graph.nodes.map((n) => n.data))];
  statements.push(db.prepare(`DELETE FROM asset_refs WHERE scene_id = ?${andGuard}`).bind(scene.id, ...guardBinds));
  for (let i = 0; i < assetIds.length; i += ASSET_IDS_PER_INSERT) {
    const slice = assetIds.slice(i, i + ASSET_IDS_PER_INSERT);
    statements.push(
      db
        .prepare(
          `INSERT INTO asset_refs (scene_id, asset_id) SELECT ?, id FROM assets WHERE user_id = ? AND id IN (${slice
            .map(() => "?")
            .join(", ")})${andGuard}`,
        )
        .bind(scene.id, userId, ...slice, ...guardBinds),
    );
  }
  // Always moves forward, even within one millisecond, so the timestamp identifies each save.
  statements.push(
    db
      .prepare(`UPDATE scenes SET updated_at = MAX(?, updated_at + 1) WHERE id = ?${guarded ? " AND updated_at = ?" : ""} RETURNING updated_at`)
      .bind(now(), scene.id, ...(guarded ? [ifUpdatedAt] : [])),
  );

  const results = await db.batch<{ updated_at: number }>(statements);
  const updated = results[results.length - 1].results[0];
  if (!updated) {
    if (guarded) return null;
    throw new HttpError(404, "Not found"); // deleted since the ownership check
  }
  return { updatedAt: updated.updated_at };
}
