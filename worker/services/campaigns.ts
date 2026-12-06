import type { Campaign, Scene, SceneLink } from "../../shared/api";
import { CAMPAIGN_GRAPH_LIMITS, type CampaignGraph } from "../../shared/campaign-graph";
import type { NodeOutline } from "../../shared/graph";
import { newId } from "../../shared/ids";
import { getCampaignOwned, getCampaignTrashed, toCampaign, toScene, type CampaignRow, type SceneRow } from "../db";
import { now } from "../http";
import { HttpError } from "../router";

// The campaign operations behind both the REST routes and the MCP tools. Inputs are already
// validated; every function is scoped to `userId` and answers 404 for anything that is not theirs.

// A D1 statement takes at most 100 bind parameters.
const LINKS_PER_INSERT = 20; // 5 columns

const CAMPAIGN_COLUMNS = "id, user_id, name, description, created_at, updated_at, deleted_at";

/** 404 unless the campaign is the user's and not in the trash. */
export async function requireCampaign(db: D1Database, userId: string, id: string): Promise<void> {
  await getCampaignOwned(db, id, userId);
}

export async function listCampaigns(db: D1Database, userId: string, trashed = false): Promise<Campaign[]> {
  const { results } = await db
    .prepare(
      trashed
        ? `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC`
        : `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<CampaignRow>();
  return results.map(toCampaign);
}

export async function createCampaign(
  db: D1Database,
  userId: string,
  body: { name: string; description: string },
): Promise<Campaign> {
  const t = now();
  const row: CampaignRow = {
    id: newId(),
    user_id: userId,
    name: body.name,
    description: body.description,
    created_at: t,
    updated_at: t,
    deleted_at: null,
  };
  await db
    .prepare("INSERT INTO campaigns (id, user_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(row.id, row.user_id, row.name, row.description, row.created_at, row.updated_at)
    .run();
  return toCampaign(row);
}

export interface CampaignDetail {
  campaign: Campaign;
  scenes: Scene[];
  links: SceneLink[];
  previews: Record<string, NodeOutline[]>;
}

export async function getCampaignDetail(db: D1Database, userId: string, id: string): Promise<CampaignDetail> {
  const campaign = await getCampaignOwned(db, id, userId);
  const [scenes, links, outlines] = await Promise.all([
    db
      .prepare(
        "SELECT id, campaign_id, user_id, name, x, y, created_at, updated_at FROM scenes WHERE campaign_id = ? ORDER BY created_at DESC",
      )
      .bind(campaign.id)
      .all<SceneRow>(),
    db.prepare("SELECT id, source, target, label FROM scene_links WHERE campaign_id = ?").bind(campaign.id).all<SceneLink>(),
    // Every scene's nodes without their data: the card miniatures need the whole campaign at once.
    db
      .prepare(
        "SELECT scene_id, id, type, x, y FROM nodes WHERE scene_id IN (SELECT id FROM scenes WHERE campaign_id = ?) ORDER BY sort",
      )
      .bind(campaign.id)
      .all<NodeOutline & { scene_id: string }>(),
  ]);
  const previews: Record<string, NodeOutline[]> = Object.fromEntries(scenes.results.map((s) => [s.id, []]));
  // The reads are not one snapshot: a scene created between them has nodes but no entry yet.
  for (const { scene_id, ...outline } of outlines.results) (previews[scene_id] ??= []).push(outline);
  return { campaign: toCampaign(campaign), scenes: scenes.results.map(toScene), links: links.results, previews };
}

export async function updateCampaign(
  db: D1Database,
  userId: string,
  id: string,
  body: { name?: string; description?: string },
): Promise<Campaign> {
  const row = await getCampaignOwned(db, id, userId);
  const next: CampaignRow = {
    ...row,
    name: body.name ?? row.name,
    description: body.description ?? row.description,
    updated_at: now(),
  };
  await db
    .prepare("UPDATE campaigns SET name = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(next.name, next.description, next.updated_at, next.id, userId)
    .run();
  return toCampaign(next);
}

// A delete only moves the campaign to the trash; its scenes and nodes stay until it is purged.
export async function trashCampaign(db: D1Database, userId: string, id: string): Promise<void> {
  const campaign = await getCampaignOwned(db, id, userId);
  const t = now();
  await db
    .prepare("UPDATE campaigns SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(t, t, campaign.id, userId)
    .run();
}

export async function restoreCampaign(db: D1Database, userId: string, id: string): Promise<Campaign> {
  const row = await getCampaignTrashed(db, id, userId);
  const next: CampaignRow = { ...row, deleted_at: null, updated_at: now() };
  await db
    .prepare("UPDATE campaigns SET deleted_at = NULL, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(next.updated_at, next.id, userId)
    .run();
  return toCampaign(next);
}

export async function purgeCampaign(db: D1Database, userId: string, id: string): Promise<void> {
  const campaign = await getCampaignTrashed(db, id, userId);
  // Scenes and nodes go with it through ON DELETE CASCADE.
  await db.prepare("DELETE FROM campaigns WHERE id = ? AND user_id = ?").bind(campaign.id, userId).run();
}

export async function createScene(
  db: D1Database,
  userId: string,
  campaignId: string,
  body: { name: string; x?: number; y?: number },
): Promise<Scene> {
  const campaign = await getCampaignOwned(db, campaignId, userId);
  // The campaign graph save carries every scene, so a campaign past its cap could never save again.
  const count = await db.prepare("SELECT COUNT(*) AS n FROM scenes WHERE campaign_id = ?").bind(campaign.id).first<number>("n");
  if ((count ?? 0) >= CAMPAIGN_GRAPH_LIMITS.maxScenes) throw new HttpError(409, "Too many scenes");
  const t = now();
  const row: SceneRow = {
    id: newId(),
    campaign_id: campaign.id,
    user_id: campaign.user_id,
    name: body.name,
    x: body.x ?? 0,
    y: body.y ?? 0,
    created_at: t,
    updated_at: t,
  };
  await db
    .prepare("INSERT INTO scenes (id, campaign_id, user_id, name, x, y, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(row.id, row.campaign_id, row.user_id, row.name, row.x, row.y, row.created_at, row.updated_at)
    .run();
  return toScene(row);
}

/** Replaces the campaign's scene positions and its whole set of links, as the canvas autosave sends them. */
export async function saveCampaignGraph(
  db: D1Database,
  userId: string,
  campaignId: string,
  graph: CampaignGraph,
): Promise<{ updatedAt: number }> {
  const campaign = await getCampaignOwned(db, campaignId, userId);

  // Link endpoints are already constrained to graph.scenes, so checking the scenes covers both.
  const { results } = await db.prepare("SELECT id FROM scenes WHERE campaign_id = ?").bind(campaign.id).all<{ id: string }>();
  const owned = new Set(results.map((row) => row.id));
  for (const scene of graph.scenes) {
    if (!owned.has(scene.id)) throw new HttpError(400, "Unknown scene", { id: scene.id });
  }

  // Scenes left out of the body keep their stored position; their scene_links rows do not survive.
  const updatedAt = now();
  const statements = graph.scenes.map((scene) =>
    db.prepare("UPDATE scenes SET x = ?, y = ? WHERE id = ? AND campaign_id = ?").bind(scene.x, scene.y, scene.id, campaign.id),
  );
  statements.push(db.prepare("DELETE FROM scene_links WHERE campaign_id = ?").bind(campaign.id));
  for (let i = 0; i < graph.links.length; i += LINKS_PER_INSERT) {
    const slice = graph.links.slice(i, i + LINKS_PER_INSERT);
    statements.push(
      db
        .prepare(
          `INSERT INTO scene_links (campaign_id, id, source, target, label) VALUES ${slice.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
        )
        .bind(...slice.flatMap((l) => [campaign.id, l.id, l.source, l.target, l.label])),
    );
  }
  statements.push(db.prepare("UPDATE campaigns SET updated_at = ? WHERE id = ?").bind(updatedAt, campaign.id));

  try {
    await db.batch(statements);
  } catch (err) {
    // A scene deleted after the ownership check above leaves a link pointing nowhere.
    if (err instanceof Error && err.message.includes("FOREIGN KEY")) throw new HttpError(409, "Scene was deleted");
    throw err;
  }
  return { updatedAt };
}

/**
 * Adds a link, or relabels the one already running the same way between the two scenes. One
 * statement decides whether the pair exists, so two calls at once cannot store it twice (the
 * canvas refuses to save a campaign with a duplicated link).
 */
export async function upsertLink(
  db: D1Database,
  userId: string,
  campaignId: string,
  link: { source: string; target: string; label: string },
): Promise<SceneLink> {
  const campaign = await getCampaignOwned(db, campaignId, userId);
  if (link.source === link.target) throw new HttpError(400, "A scene cannot link to itself");
  const { results } = await db
    .prepare("SELECT id FROM scenes WHERE campaign_id = ? AND id IN (?, ?)")
    .bind(campaign.id, link.source, link.target)
    .all<{ id: string }>();
  if (results.length !== 2) throw new HttpError(404, "Both scenes must be in this campaign");

  const id = newId();
  const [, inserted] = await db.batch([
    db
      .prepare("UPDATE scene_links SET label = ? WHERE campaign_id = ? AND source = ? AND target = ?")
      .bind(link.label, campaign.id, link.source, link.target),
    db
      .prepare(
        `INSERT INTO scene_links (campaign_id, id, source, target, label)
         SELECT ?1, ?2, ?3, ?4, ?5
         WHERE NOT EXISTS (SELECT 1 FROM scene_links WHERE campaign_id = ?1 AND source = ?3 AND target = ?4)
           AND (SELECT COUNT(*) FROM scene_links WHERE campaign_id = ?1) < ?6`,
      )
      .bind(campaign.id, id, link.source, link.target, link.label, CAMPAIGN_GRAPH_LIMITS.maxLinks),
    db.prepare("UPDATE campaigns SET updated_at = ? WHERE id = ?").bind(now(), campaign.id),
  ]);
  const stored = await db
    .prepare("SELECT id, source, target, label FROM scene_links WHERE campaign_id = ? AND source = ? AND target = ?")
    .bind(campaign.id, link.source, link.target)
    .first<SceneLink>();
  if (!stored) {
    if (inserted.meta.changes === 0) throw new HttpError(409, "Too many links");
    throw new HttpError(409, "Scene was deleted");
  }
  return stored;
}

/** Removes the link running from `source` to `target`; false when there was none. */
export async function removeLink(
  db: D1Database,
  userId: string,
  campaignId: string,
  link: { source: string; target: string },
): Promise<boolean> {
  const campaign = await getCampaignOwned(db, campaignId, userId);
  const [deleted] = await db.batch([
    db
      .prepare("DELETE FROM scene_links WHERE campaign_id = ? AND source = ? AND target = ?")
      .bind(campaign.id, link.source, link.target),
    db.prepare("UPDATE campaigns SET updated_at = ? WHERE id = ?").bind(now(), campaign.id),
  ]);
  return deleted.meta.changes > 0;
}
