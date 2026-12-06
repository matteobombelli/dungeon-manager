import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_BASE, API_PREFIX, CampaignCreate, CampaignUpdate, SceneCreate, SceneUpdate } from "../../shared/api";
import { CAMPAIGN_GRAPH_LIMITS } from "../../shared/campaign-graph";
import { GRAPH_LIMITS, GraphSchema, type Graph, type GraphNode } from "../../shared/graph";
import { GROUP_LIMITS } from "../../shared/nodes/group";
import { NODE_TYPES, NODE_TYPE_IDS, type NodeTypeId } from "../../shared/nodes/registry";
import { readBounded } from "../http";
import { HttpError } from "../router";
import {
  ASSET_CONTENT_TYPES,
  AUDIO_MAX_BYTES,
  IMAGE_MAX_BYTES,
  createAsset,
  createUploadTicket,
  getAssetOwned,
  maxBytesFor,
  mediaType,
} from "../services/assets";
import * as campaigns from "../services/campaigns";
import * as scenes from "../services/scenes";
import {
  GRID_NOTE,
  ToolError,
  buildNode,
  childrenOf,
  defaultView,
  describeIssues,
  freeSlots,
  isObject,
  mergeData,
  outlineOf,
  requireGroup,
  requireNode,
  titleOf,
  viewOf,
  type NodeSpec,
} from "./nodes";

/** What a granted token carries: the account it acts for. */
export interface McpProps {
  userId: string;
}

interface Scope {
  env: Env;
  db: D1Database;
  userId: string;
  /** The app's address, for links the user can open. */
  appUrl: string;
}

const INSTRUCTIONS = `Dungeon Manager is the user's DnD campaign builder. A campaign is a canvas of scenes joined by directed links ("leads to"); a scene is a canvas of nodes: map, event, statblock, character, music, custom, and group (a frame holding its own nodes, one level deep). Everything is addressed by id: list_campaigns, then get_campaign for its scenes and links, then get_scene for a scene's nodes.

Node data differs by type; call get_node_types before writing a type for the first time. create_nodes and update_nodes take partial data: each top-level field you give replaces that field, the rest keep their defaults or stored values. Positions are canvas pixels; leave x and y out and new things are placed clear of what is there.

Images and audio are uploaded first (upload_asset, or create_upload_url for local or large files) and then referenced by asset id in node data.

Results carry a url the user can open. A browser tab that already has the campaign open shows changes after a reload; if the user edits a scene in a tab that has not been reloaded, that tab's version replaces yours.`;

const NODE_TYPE_NOTES: Record<NodeTypeId, string> = {
  map: `A grid battle map. ${GRID_NOTE} Changing cols or rows without a grid keeps what was painted. strokes are freehand lines in map pixels (cell column c starts at x = c * cellSize), points flat as [x0, y0, x1, y1, …]. backgroundAssetId is an uploaded image drawn under the grid.`,
  event: 'Something that happens in the scene, with optional ability checks. A check\'s skill is a skill name, "save" for a saving throw on its ability, or null for a plain ability check; check ids are filled in when left out.',
  statblock:
    "A 5e creature. savingThrows and skills hold only the proficient ones, as total modifiers. xp follows challengeRating unless given. tracker is the live encounter state and is replaced whole: currentHp null means full health, the counters null mean untouched. hiddenSections lists editor sections the user removed.",
  character: "A player character or NPC. portraitAssetId is an uploaded image.",
  music: "A track the user plays during the scene. assetId is an uploaded audio file; volume is 0 to 1, fadeIn in seconds.",
  custom:
    "Free-form notes: fields is the ordered list of {key, label, kind} (kind text, number or image; key lowercase letters, digits, underscores) and values holds each field's value by key (an image field holds an asset id). The first text field's value is the card title.",
  group: "A frame holding other nodes: {name, nodes}. Create it with nodes inside, or add to it with create_nodes and group_id. Groups do not nest.",
};

// --- Input shapes ---

const Id = z.string().min(1);
const NodeType = z.enum(NODE_TYPE_IDS);
const Position = z.number().describe("Canvas pixels; leave out to be placed automatically");
const NodeData = z
  .record(z.string(), z.unknown())
  .describe("Fields of the node's data; see get_node_types. Each top-level field given replaces that field");

const MAX_BATCH = 100;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };

function failure(text: string): Result {
  return { content: [{ type: "text", text }], isError: true };
}

/** Runs a tool: its value as JSON, or the mistake as an error result the agent can act on. */
async function run(fn: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await fn();
    if (isObject(value) && Array.isArray(value.content)) return value as Result;
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
  } catch (err) {
    if (err instanceof ToolError) return failure(err.message);
    if (err instanceof HttpError) {
      if (err.status === 404) return failure("Not found. Check the id; a campaign in the trash has to be restored first.");
      return failure(err.details === undefined ? err.message : `${err.message}: ${JSON.stringify(err.details)}`);
    }
    if (err instanceof z.ZodError) {
      return failure(err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("\n"));
    }
    throw err;
  }
}

// --- Scenes are read, changed and written back whole ---

const SAVE_ATTEMPTS = 6;

/**
 * Applies `change` to the scene's graph and saves it. The save only lands if the scene is still
 * as it was read, so two tool calls on one scene at once cannot drop each other's work: the
 * loser reads the new state and applies its change again.
 */
async function mutateScene<T>(s: Scope, sceneId: string, change: (graph: Graph) => T): Promise<{ result: T; campaignId: string }> {
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    const { scene, graph } = await scenes.loadScene(s.db, s.userId, sceneId);
    const result = change(graph);
    if (graph.nodes.length > GRAPH_LIMITS.maxNodes) throw new ToolError(`A scene holds at most ${GRAPH_LIMITS.maxNodes} nodes`);
    for (const node of graph.nodes) {
      if (node.type === "group" && childrenOf(node).length > GROUP_LIMITS.maxNodes) {
        throw new ToolError(`A group holds at most ${GROUP_LIMITS.maxNodes} nodes`);
      }
    }
    const parsed = GraphSchema.safeParse(graph);
    if (!parsed.success) throw new ToolError(`Invalid node data:\n${describeIssues(parsed.error, graph)}`);
    if (await scenes.saveSceneGraph(s.db, s.userId, scene, parsed.data, scene.updated_at)) {
      return { result, campaignId: scene.campaign_id };
    }
  }
  throw new ToolError("The scene kept changing while this was being saved. Try again.");
}

function sceneUrl(s: Scope, campaignId: string, sceneId: string): string {
  return `${s.appUrl}/campaigns/${campaignId}/scenes/${sceneId}`;
}

// --- Search ---

/** The strings in a node's data that contain `needle`, each with the path to it. */
function matchesIn(value: unknown, needle: string, path: string, into: { field: string; text: string }[]): void {
  if (into.length >= 3) return;
  if (typeof value === "string") {
    const at = value.toLowerCase().indexOf(needle);
    if (at === -1) return;
    const start = Math.max(0, at - 60);
    const end = Math.min(value.length, at + needle.length + 60);
    into.push({ field: path, text: `${start > 0 ? "…" : ""}${value.slice(start, end)}${end < value.length ? "…" : ""}` });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => matchesIn(v, needle, `${path}[${i}]`, into));
  } else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) matchesIn(v, needle, path ? `${path}.${k}` : k, into);
  }
}

const SEARCH_LIMIT = 40;

async function search(s: Scope, query: string, campaignId?: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) throw new ToolError("Give something to search for");
  const like = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
  const inCampaign = campaignId ? " AND c.id = ?3" : "";
  const binds = campaignId ? [s.userId, like, campaignId] : [s.userId, like];

  const [campaignRows, sceneRows, nodeRows] = await Promise.all([
    s.db
      .prepare(
        `SELECT c.id, c.name, c.description FROM campaigns c WHERE c.user_id = ?1 AND c.deleted_at IS NULL AND (c.name LIKE ?2 ESCAPE '\\' OR c.description LIKE ?2 ESCAPE '\\')${inCampaign} LIMIT ${SEARCH_LIMIT}`,
      )
      .bind(...binds)
      .all<{ id: string; name: string; description: string }>(),
    s.db
      .prepare(
        `SELECT s.id, s.name, c.id AS campaign_id, c.name AS campaign_name FROM scenes s JOIN campaigns c ON c.id = s.campaign_id WHERE s.user_id = ?1 AND c.deleted_at IS NULL AND s.name LIKE ?2 ESCAPE '\\'${inCampaign} LIMIT ${SEARCH_LIMIT}`,
      )
      .bind(...binds)
      .all<{ id: string; name: string; campaign_id: string; campaign_name: string }>(),
    // The stored JSON also matches on its keys and escapes, so each row is checked again below.
    s.db
      .prepare(
        `SELECT n.id, n.type, n.data, s.id AS scene_id, s.name AS scene_name, c.id AS campaign_id, c.name AS campaign_name FROM nodes n JOIN scenes s ON s.id = n.scene_id JOIN campaigns c ON c.id = s.campaign_id WHERE s.user_id = ?1 AND c.deleted_at IS NULL AND n.data LIKE ?2 ESCAPE '\\'${inCampaign} LIMIT 300`,
      )
      .bind(...binds)
      .all<{ id: string; type: NodeTypeId; data: string; scene_id: string; scene_name: string; campaign_id: string; campaign_name: string }>(),
  ]);

  const nodes: unknown[] = [];
  const consider = (node: GraphNode, row: (typeof nodeRows.results)[number], group?: GraphNode) => {
    if (nodes.length >= SEARCH_LIMIT) return;
    if (node.type === "group") {
      for (const child of childrenOf(node)) consider(child, row, node);
      if (!titleOf(node).toLowerCase().includes(needle)) return;
    }
    const matches: { field: string; text: string }[] = [];
    // A map's cells and strokes are numbers; a group's children were just looked at one by one.
    matchesIn(node.type === "group" ? { name: (node.data as { name: string }).name } : node.data, needle, "", matches);
    if (matches.length === 0) return;
    nodes.push({
      node_id: node.id,
      type: node.type,
      title: titleOf(node),
      ...(group ? { group_id: group.id, group: titleOf(group) } : {}),
      scene_id: row.scene_id,
      scene: row.scene_name,
      campaign_id: row.campaign_id,
      campaign: row.campaign_name,
      matches,
    });
  };
  for (const row of nodeRows.results) {
    consider({ id: row.id, type: row.type, x: 0, y: 0, data: JSON.parse(row.data) as unknown }, row);
  }
  return {
    campaigns: campaignRows.results.map((c) => ({ ...c, url: `${s.appUrl}/campaigns/${c.id}` })),
    scenes: sceneRows.results.map((r) => ({
      scene_id: r.id,
      name: r.name,
      campaign_id: r.campaign_id,
      campaign: r.campaign_name,
      url: sceneUrl(s, r.campaign_id, r.id),
    })),
    nodes,
  };
}

// --- Assets ---

const INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  try {
    const binary = atob(text.replace(/^data:[^,]*,/, "").replace(/\s+/g, ""));
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    throw new ToolError("data_base64 is not valid base64");
  }
}

const UPLOAD_LIMITS = `Images (png, jpeg, webp, gif) up to ${IMAGE_MAX_BYTES / 1024 / 1024} MB; audio (mp3, ogg, opus, wav, m4a, aac, webm, flac) up to ${AUDIO_MAX_BYTES / 1024 / 1024} MB.`;

async function uploadAsset(s: Scope, input: { url?: string; data_base64?: string; content_type?: string }) {
  if ((input.url === undefined) === (input.data_base64 === undefined)) throw new ToolError("Give either url or data_base64");
  const declaredType = input.content_type ? mediaType(input.content_type) : undefined;
  if (input.data_base64 !== undefined) {
    if (!declaredType) throw new ToolError(`content_type is required with data_base64: one of ${ASSET_CONTENT_TYPES.join(", ")}`);
    return createAsset(s.env, s.userId, declaredType, fromBase64(input.data_base64));
  }

  let url: URL;
  try {
    url = new URL(input.url!);
  } catch {
    throw new ToolError("url is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ToolError("url must be http or https");
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw new ToolError("Could not fetch that url");
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new ToolError(`Fetching that url answered ${res.status}`);
  }
  const contentType = declaredType ?? mediaType(res.headers.get("Content-Type"));
  let maxBytes: number;
  try {
    maxBytes = maxBytesFor(contentType);
  } catch {
    await res.body?.cancel();
    throw new ToolError(
      `The url serves "${contentType || "an unknown type"}", which is not accepted. ${UPLOAD_LIMITS} If the server mislabels the file, pass content_type.`,
    );
  }
  return createAsset(s.env, s.userId, contentType, await readBounded(res.body, maxBytes));
}

async function getAsset(s: Scope, id: string): Promise<Result | Record<string, unknown>> {
  const row = await getAssetOwned(s.db, id, s.userId);
  const meta = { id: row.id, contentType: row.content_type, size: row.size, url: `${new URL(s.appUrl).origin}${API_PREFIX}/assets/${row.id}` };
  if (!row.content_type.startsWith("image/") || row.size > INLINE_IMAGE_MAX_BYTES) {
    return { ...meta, note: "Only images up to 1 MB are returned inline; the url needs the user's browser session." };
  }
  const object = await s.env.BUCKET.get(row.r2_key);
  if (!object) throw new HttpError(404, "Not found");
  return {
    content: [
      { type: "text", text: JSON.stringify(meta) },
      { type: "image", data: toBase64(new Uint8Array(await object.arrayBuffer())), mimeType: row.content_type },
    ],
  };
}

// --- The server ---

export function buildServer(env: Env, userId: string, origin: string): McpServer {
  const s: Scope = { env, db: env.DB, userId, appUrl: `${origin}${APP_BASE}` };
  const server = new McpServer({ name: "dungeon-manager", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const readOnly = { readOnlyHint: true };
  const destructive = { destructiveHint: true };
  const campaignView = <T extends { id: string }>(c: T) => ({ ...c, url: `${s.appUrl}/campaigns/${c.id}` });

  // Campaigns

  server.registerTool(
    "list_campaigns",
    {
      description: "The user's campaigns, newest first. With trashed, the ones in the trash instead (restore_campaign brings one back).",
      inputSchema: z.object({ trashed: z.boolean().optional() }),
      annotations: readOnly,
    },
    ({ trashed }) => run(async () => (await campaigns.listCampaigns(s.db, s.userId, trashed)).map(campaignView)),
  );

  server.registerTool(
    "get_campaign",
    {
      description:
        "One campaign: its scenes (with the type and title of each node in them, groups included as one node) and the directed links between scenes.",
      inputSchema: z.object({ campaign_id: Id }),
      annotations: readOnly,
    },
    ({ campaign_id }) =>
      run(async () => {
        const detail = await campaigns.getCampaignDetail(s.db, s.userId, campaign_id);
        // Titles without the rest of the data, so a campaign of large maps still reads in one go.
        const { results } = await s.db
          .prepare(
            "SELECT scene_id, id, type, COALESCE(json_extract(data, '$.name'), json_extract(data, '$.title')) AS title FROM nodes WHERE scene_id IN (SELECT id FROM scenes WHERE campaign_id = ?) ORDER BY sort",
          )
          .bind(campaign_id)
          .all<{ scene_id: string; id: string; type: NodeTypeId; title: unknown }>();
        const nodes: Record<string, unknown[]> = {};
        for (const n of results) {
          const title = typeof n.title === "string" && n.title ? n.title : (NODE_TYPES[n.type]?.label ?? n.type);
          (nodes[n.scene_id] ??= []).push({ id: n.id, type: n.type, title });
        }
        return {
          campaign: campaignView(detail.campaign),
          scenes: detail.scenes.map((scene) => ({
            id: scene.id,
            name: scene.name,
            x: scene.x,
            y: scene.y,
            url: sceneUrl(s, campaign_id, scene.id),
            nodes: nodes[scene.id] ?? [],
          })),
          links: detail.links,
        };
      }),
  );

  server.registerTool(
    "create_campaign",
    { description: "Create a campaign.", inputSchema: z.object({ name: z.string(), description: z.string().optional() }) },
    (input) => run(async () => campaignView(await campaigns.createCampaign(s.db, s.userId, CampaignCreate.parse(input)))),
  );

  server.registerTool(
    "update_campaign",
    {
      description: "Rename a campaign or change its description.",
      inputSchema: z.object({ campaign_id: Id, name: z.string().optional(), description: z.string().optional() }),
    },
    ({ campaign_id, ...patch }) =>
      run(async () => campaignView(await campaigns.updateCampaign(s.db, s.userId, campaign_id, CampaignUpdate.parse(patch)))),
  );

  server.registerTool(
    "delete_campaign",
    {
      description: "Move a campaign to the trash. Nothing is lost: restore_campaign brings it back with its scenes.",
      inputSchema: z.object({ campaign_id: Id }),
      annotations: destructive,
    },
    ({ campaign_id }) =>
      run(async () => {
        await campaigns.trashCampaign(s.db, s.userId, campaign_id);
        return { trashed: campaign_id };
      }),
  );

  server.registerTool(
    "restore_campaign",
    { description: "Bring a campaign back from the trash.", inputSchema: z.object({ campaign_id: Id }) },
    ({ campaign_id }) => run(async () => campaignView(await campaigns.restoreCampaign(s.db, s.userId, campaign_id))),
  );

  server.registerTool(
    "purge_campaign",
    {
      description:
        "Permanently delete a campaign that is in the trash, with all its scenes and nodes. This cannot be undone; only do it when the user asked for exactly this.",
      inputSchema: z.object({ campaign_id: Id }),
      annotations: destructive,
    },
    ({ campaign_id }) =>
      run(async () => {
        await campaigns.purgeCampaign(s.db, s.userId, campaign_id);
        return { deleted: campaign_id };
      }),
  );

  // Scenes and links

  server.registerTool(
    "create_scenes",
    {
      description: "Add scenes to a campaign. Without x and y they are placed in a row clear of the existing scenes.",
      inputSchema: z.object({
        campaign_id: Id,
        scenes: z.array(z.object({ name: z.string(), x: Position.optional(), y: Position.optional() })).min(1).max(MAX_BATCH),
      }),
    },
    ({ campaign_id, scenes: specs }) =>
      run(async () => {
        const parsed = specs.map((spec) => SceneCreate.parse(spec));
        const { scenes: existing } = await campaigns.getCampaignDetail(s.db, s.userId, campaign_id);
        const slots = freeSlots(existing, parsed.length, 280);
        const created = [];
        for (const [i, spec] of parsed.entries()) {
          const scene = await campaigns.createScene(s.db, s.userId, campaign_id, { ...slots[i], ...spec });
          created.push({ id: scene.id, name: scene.name, x: scene.x, y: scene.y, url: sceneUrl(s, campaign_id, scene.id) });
        }
        return created;
      }),
  );

  server.registerTool(
    "update_scene",
    {
      description: "Rename a scene or move it on the campaign canvas.",
      inputSchema: z.object({ scene_id: Id, name: z.string().optional(), x: z.number().optional(), y: z.number().optional() }),
    },
    ({ scene_id, name, x, y }) =>
      run(async () => {
        const patch = { ...(name === undefined ? {} : SceneUpdate.parse({ name })), x, y };
        const scene = await scenes.updateScene(s.db, s.userId, scene_id, patch);
        return { id: scene.id, name: scene.name, x: scene.x, y: scene.y, url: sceneUrl(s, scene.campaignId, scene.id) };
      }),
  );

  server.registerTool(
    "delete_scene",
    {
      description: "Permanently delete a scene, its nodes and its links. There is no trash for scenes: this cannot be undone.",
      inputSchema: z.object({ scene_id: Id }),
      annotations: destructive,
    },
    ({ scene_id }) =>
      run(async () => {
        await scenes.deleteScene(s.db, s.userId, scene_id);
        return { deleted: scene_id };
      }),
  );

  const LinkEnds = { source: Id.describe("Scene id the link leaves"), target: Id.describe("Scene id the link points to") };

  server.registerTool(
    "link_scenes",
    {
      description:
        "Draw directed links between scenes of one campaign, or relabel the ones already there (a link is identified by its source and target; the reverse direction is a separate link).",
      inputSchema: z.object({
        campaign_id: Id,
        links: z
          .array(z.object({ ...LinkEnds, label: z.string().max(CAMPAIGN_GRAPH_LIMITS.maxLabel).optional().describe("Text shown on the arrow") }))
          .min(1)
          .max(MAX_BATCH),
      }),
    },
    ({ campaign_id, links }) =>
      run(async () => {
        const stored = [];
        for (const link of links) stored.push(await campaigns.upsertLink(s.db, s.userId, campaign_id, { ...link, label: link.label ?? "" }));
        return stored;
      }),
  );

  server.registerTool(
    "unlink_scenes",
    {
      description: "Remove links between scenes, each identified by its source and target.",
      inputSchema: z.object({ campaign_id: Id, links: z.array(z.object(LinkEnds)).min(1).max(MAX_BATCH) }),
      annotations: destructive,
    },
    ({ campaign_id, links }) =>
      run(async () => {
        const removed = [];
        for (const link of links) removed.push({ ...link, removed: await campaigns.removeLink(s.db, s.userId, campaign_id, link) });
        return removed;
      }),
  );

  // Nodes

  server.registerTool(
    "get_node_types",
    {
      description:
        "What each node type's data looks like: notes, the defaults a new node starts from, and its JSON Schema. Read this before creating or editing a type for the first time.",
      inputSchema: z.object({ type: NodeType.optional().describe("One type; all of them when left out") }),
      annotations: readOnly,
    },
    ({ type }) =>
      run(async () =>
        (type ? [type] : NODE_TYPE_IDS).map((id) => {
          let schema: unknown;
          try {
            schema = z.toJSONSchema(NODE_TYPES[id].schema, { io: "input", unrepresentable: "any" });
          } catch {
            schema = undefined;
          }
          return { type: id, label: NODE_TYPES[id].label, notes: NODE_TYPE_NOTES[id], defaults: defaultView(id), schema };
        }),
      ),
  );

  server.registerTool(
    "get_scene",
    {
      description:
        'A scene and its nodes. detail "full" (default) includes every node\'s data, a group\'s nodes nested inside it; "outline" gives ids, types, titles and positions only, for scenes with many or large nodes (then get_node for the ones you need).',
      inputSchema: z.object({ scene_id: Id, detail: z.enum(["full", "outline"]).optional() }),
      annotations: readOnly,
    },
    ({ scene_id, detail }) =>
      run(async () => {
        const { scene, graph } = await scenes.loadScene(s.db, s.userId, scene_id);
        return {
          scene: { id: scene.id, campaign_id: scene.campaign_id, name: scene.name, url: sceneUrl(s, scene.campaign_id, scene.id) },
          nodes: graph.nodes.map(detail === "outline" ? outlineOf : viewOf),
        };
      }),
  );

  server.registerTool(
    "get_node",
    {
      description: "One node in full, whether it sits in the scene or inside a group.",
      inputSchema: z.object({ scene_id: Id, node_id: Id }),
      annotations: readOnly,
    },
    ({ scene_id, node_id }) =>
      run(async () => {
        const { graph } = await scenes.loadScene(s.db, s.userId, scene_id);
        const { node, group } = requireNode(graph, node_id);
        return { ...viewOf(node), ...(group ? { group_id: group.id } : {}) };
      }),
  );

  server.registerTool(
    "create_nodes",
    {
      description:
        "Add nodes to a scene, or into one of its groups with group_id. Each node's data is laid over its type's defaults, so give only what differs (get_node_types shows the fields). A group can be created with its nodes inside: data {name, nodes: [{type, data}, …]}.",
      inputSchema: z.object({
        scene_id: Id,
        group_id: Id.optional().describe("Put the nodes inside this group instead of the scene"),
        nodes: z
          .array(z.object({ type: NodeType, x: Position.optional(), y: Position.optional(), data: NodeData.optional() }))
          .min(1)
          .max(MAX_BATCH),
      }),
    },
    ({ scene_id, group_id, nodes: specs }) =>
      run(async () => {
        const { result, campaignId } = await mutateScene(s, scene_id, (graph) => {
          const list = group_id ? childrenOf(requireGroup(graph, group_id)) : graph.nodes;
          const slots = freeSlots(list, specs.length);
          const created = specs.map((spec, i) => buildNode(spec as NodeSpec, slots[i], group_id !== undefined));
          list.push(...created);
          return created.map(outlineOf);
        });
        return { created: result, url: sceneUrl(s, campaignId, scene_id) };
      }),
  );

  server.registerTool(
    "update_nodes",
    {
      description:
        "Edit nodes of a scene, in it or inside its groups: move them (x, y) and change their data. Each top-level data field given replaces the stored one whole (to change one entry of a list or object, send the whole list or object); fields left out stay. For a group only its name can be changed here. All the edits land together or not at all.",
      inputSchema: z.object({
        scene_id: Id,
        nodes: z
          .array(z.object({ id: Id, x: z.number().optional(), y: z.number().optional(), data: NodeData.optional() }))
          .min(1)
          .max(MAX_BATCH),
      }),
    },
    ({ scene_id, nodes: patches }) =>
      run(async () => {
        const { result, campaignId } = await mutateScene(s, scene_id, (graph) =>
          patches.map((patch) => {
            const { node } = requireNode(graph, patch.id);
            if (patch.x !== undefined) node.x = patch.x;
            if (patch.y !== undefined) node.y = patch.y;
            if (patch.data !== undefined) node.data = mergeData(node.type, node.data as Record<string, unknown>, patch.data);
            return outlineOf(node);
          }),
        );
        return { updated: result, url: sceneUrl(s, campaignId, scene_id) };
      }),
  );

  server.registerTool(
    "move_nodes",
    {
      description: "Move nodes of a scene into one of its groups, or out of their group into the scene (group_id null). They are placed clear of what is already there.",
      inputSchema: z.object({ scene_id: Id, node_ids: z.array(Id).min(1).max(MAX_BATCH), group_id: Id.nullable() }),
    },
    ({ scene_id, node_ids, group_id }) =>
      run(async () => {
        const { result, campaignId } = await mutateScene(s, scene_id, (graph) => {
          const target = group_id ? requireGroup(graph, group_id) : null;
          const destination = target ? childrenOf(target) : graph.nodes;
          const moving = [...new Set(node_ids)].map((id) => requireNode(graph, id)).filter((found) => found.list !== destination);
          if (target && moving.some((found) => found.node.type === "group")) throw new ToolError("A group cannot hold another group");
          const slots = freeSlots(destination, moving.length);
          return moving.map(({ node, list }, i) => {
            list.splice(list.indexOf(node), 1);
            Object.assign(node, slots[i]);
            destination.push(node);
            return outlineOf(node);
          });
        });
        return { moved: result, url: sceneUrl(s, campaignId, scene_id) };
      }),
  );

  server.registerTool(
    "delete_nodes",
    {
      description: "Delete nodes from a scene or from its groups. Deleting a group deletes the nodes inside it. This cannot be undone from here.",
      inputSchema: z.object({ scene_id: Id, node_ids: z.array(Id).min(1).max(MAX_BATCH) }),
      annotations: destructive,
    },
    ({ scene_id, node_ids }) =>
      run(async () => {
        const { result, campaignId } = await mutateScene(s, scene_id, (graph) =>
          [...new Set(node_ids)].map((id) => {
            const { node, list } = requireNode(graph, id);
            list.splice(list.indexOf(node), 1);
            return { id: node.id, type: node.type, title: titleOf(node) };
          }),
        );
        return { deleted: result, url: sceneUrl(s, campaignId, scene_id) };
      }),
  );

  server.registerTool(
    "search",
    {
      description: "Find campaigns, scenes and nodes whose text contains the query (case-insensitive), across the account or in one campaign.",
      inputSchema: z.object({ query: z.string(), campaign_id: Id.optional() }),
      annotations: readOnly,
    },
    ({ query, campaign_id }) => run(() => search(s, query, campaign_id)),
  );

  // Files

  server.registerTool(
    "upload_asset",
    {
      description: `Store an image or audio file and get its asset id, to put in node data (a character's portraitAssetId, a map's backgroundAssetId, a music node's assetId, a custom image field). Give a public url to fetch it from, or small files inline as data_base64 with content_type. For a file on the user's machine, or anything big, use create_upload_url instead. ${UPLOAD_LIMITS} Files no node references are removed after 30 days.`,
      inputSchema: z.object({
        url: z.string().optional().describe("Public http(s) address of the file"),
        data_base64: z.string().optional().describe("The file's bytes, base64"),
        content_type: z.string().optional().describe("Required with data_base64; with url it overrides what the server reports"),
      }),
    },
    (input) => run(() => uploadAsset(s, input)),
  );

  server.registerTool(
    "create_upload_url",
    {
      description: `Get a temporary address that accepts file uploads over plain HTTP, for files on the user's machine or too large for upload_asset. POST each file's bytes to it with its Content-Type header; each answer is {"asset": {"id", …}}. The address works for any number of files for 30 minutes and can do nothing but upload. ${UPLOAD_LIMITS}`,
      inputSchema: z.object({}),
    },
    () =>
      run(async () => {
        const { ticket, expiresAt } = await createUploadTicket(s.db, s.userId);
        const uploadUrl = `${new URL(s.appUrl).origin}${API_PREFIX}/uploads/${ticket}`;
        return {
          upload_url: uploadUrl,
          method: "POST",
          expires_at: new Date(expiresAt).toISOString(),
          example: `curl -sS -X POST -H "Content-Type: audio/mpeg" --data-binary @track.mp3 "${uploadUrl}"`,
          content_types: ASSET_CONTENT_TYPES,
        };
      }),
  );

  server.registerTool(
    "get_asset",
    {
      description: "An uploaded file's type and size. An image up to 1 MB is returned too, so you can look at it.",
      inputSchema: z.object({ asset_id: Id }),
      annotations: readOnly,
    },
    ({ asset_id }) => run(() => getAsset(s, asset_id)),
  );

  return server;
}

// Room for a scene's worth of node data, or a small file as base64, in one tool call.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/** The resource server's handler: the token was checked, and `props` says whose account it opens. */
export function handleMcp(request: Request, env: Env, props: McpProps): Promise<Response> {
  const { origin } = new URL(request.url);
  return createMcpHandler(() => buildServer(env, props.userId, origin), { maxRequestBodySize: MAX_REQUEST_BYTES }).fetch(request);
}
