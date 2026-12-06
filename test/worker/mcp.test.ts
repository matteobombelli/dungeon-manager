import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonRequest, registerAndLogin } from "./helpers";

const ORIGIN = "https://apps.matteob.dev";
const BASE = "/projects/dungeon-manager";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function fetchApp(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(ORIGIN + path, { redirect: "manual", ...init }));
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function registerClient(): Promise<string> {
  const res = await fetchApp(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function authorizeUrl(clientId: string) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
    resource: `${ORIGIN}${BASE}/mcp`,
  });
  return { path: `${BASE}/authorize?${q}`, verifier };
}

/** Opens the consent page as the signed-in user and returns what its form posts back, cookies included. */
async function openConsent(path: string, cookie: string) {
  const res = await fetchApp(path, { headers: { Cookie: cookie } });
  expect(res.status, await res.clone().text()).toBe(200);
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
  const consentCookies = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  return { html, handle, cookies: [cookie, ...consentCookies].join("; ") };
}

function decide(path: string, cookies: string, handle: string, decision: string): Promise<Response> {
  return fetchApp(path, {
    method: "POST",
    headers: { Cookie: cookies, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision }),
  });
}

/** Runs the whole OAuth flow for a fresh user and returns an MCP access token with their session cookie. */
async function connect(email: string): Promise<{ token: string; cookie: string }> {
  const { cookie } = await registerAndLogin(email);
  const clientId = await registerClient();
  const { path, verifier } = await authorizeUrl(clientId);
  const { handle, cookies } = await openConsent(path, cookie);
  const approve = await decide(path, cookies, handle, "allow");
  expect(approve.status, await approve.clone().text()).toBe(302);
  const callback = new URL(approve.headers.get("Location")!);
  expect(callback.searchParams.get("iss")).toBe(`${ORIGIN}${BASE}`);
  const res = await fetchApp(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return { token: ((await res.json()) as { access_token: string }).access_token, cookie };
}

let rpcId = 0;
async function rpc(token: string, method: string, params: unknown = {}): Promise<Record<string, unknown>> {
  const res = await fetchApp(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const text = await res.text();
  // Streamable HTTP may answer with a single SSE event instead of plain JSON.
  const payload = res.headers.get("Content-Type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5))
        .join("")
    : text;
  const message = JSON.parse(payload) as { result?: Record<string, unknown>; error?: unknown };
  if (message.error) throw new Error(JSON.stringify(message.error));
  return message.result!;
}

type Content = { type: string; text?: string; data?: string; mimeType?: string };

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ data: any; isError: boolean; content: Content[] }> {
  const result = (await rpc(token, "tools/call", { name, arguments: args })) as { content: Content[]; isError?: boolean };
  const text = result.content[0].text!;
  return { data: result.isError ? text : JSON.parse(text), isError: !!result.isError, content: result.content };
}

/** A tool call that must succeed. */
async function ok(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const { data, isError } = await call(token, name, args);
  expect(isError, String(data)).toBe(false);
  return data;
}

async function campaignWithScene(token: string, name = "Lost Mine") {
  const campaign = await ok(token, "create_campaign", { name });
  const [scene] = await ok(token, "create_scenes", { campaign_id: campaign.id, scenes: [{ name: "Cave mouth" }] });
  return { campaign, scene };
}

// A 1x1 transparent PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("OAuth", () => {
  it("publishes its discovery documents under the app's path", async () => {
    const as = await fetchApp(`/.well-known/oauth-authorization-server${BASE}`);
    expect(as.status).toBe(200);
    const metadata = await as.json();
    expect(metadata).toMatchObject({
      issuer: `${ORIGIN}${BASE}`,
      authorization_endpoint: `${ORIGIN}${BASE}/authorize`,
      token_endpoint: `${ORIGIN}${BASE}/oauth/token`,
      registration_endpoint: `${ORIGIN}${BASE}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });

    // A client that appends the well-known segment instead of inserting it gets the same document.
    for (const alias of ["oauth-authorization-server", "openid-configuration"]) {
      const res = await fetchApp(`${BASE}/.well-known/${alias}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(metadata);
    }

    const resource = await fetchApp(`/.well-known/oauth-protected-resource${BASE}/mcp`);
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({
      resource: `${ORIGIN}${BASE}/mcp`,
      authorization_servers: [`${ORIGIN}${BASE}`],
    });
  });

  it("does not answer for the whole host", async () => {
    // The bare well-known paths belong to whatever else runs on the host, never to this app.
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"]) {
      const res = await fetchApp(path);
      expect(res.headers.get("Content-Type") ?? "").not.toContain("application/json");
    }
  });

  it("challenges a request without a token, pointing at the resource metadata", async () => {
    const res = await fetchApp(`${BASE}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource${BASE}/mcp`);

    const bad = await fetchApp(`${BASE}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope" }, body: "{}" });
    expect(bad.status).toBe(401);
  });

  it("sends a signed-out user to log in, then shows consent", async () => {
    const { cookie } = await registerAndLogin("oauth-consent@example.com");
    const { path } = await authorizeUrl(await registerClient());

    const signedOut = await fetchApp(path);
    expect(signedOut.status).toBe(302);
    const login = new URL(signedOut.headers.get("Location")!);
    expect(login.pathname).toBe(`${BASE}/login`);
    expect(login.searchParams.get("next")).toBe(path);

    const { html } = await openConsent(path, cookie);
    expect(html).toContain("Allow Claude?");
    // Any client can call itself Claude, so the page says where access goes.
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).toContain("oauth-consent@example.com");
  });

  it("denies, and refuses an approval from another browser or without a session", async () => {
    const { cookie } = await registerAndLogin("oauth-deny@example.com");
    const { path } = await authorizeUrl(await registerClient());

    const first = await openConsent(path, cookie);
    const denied = await decide(path, first.cookies, first.handle, "deny");
    expect(denied.status).toBe(302);
    const back = new URL(denied.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();

    // The handle alone is not enough: the page's own cookie has to come back with it.
    const second = await openConsent(path, cookie);
    const stolen = await decide(path, cookie, second.handle, "allow");
    expect(stolen.status).toBe(400);
    expect(stolen.headers.get("Location")).toBeNull();

    const third = await openConsent(path, cookie);
    const signedOut = await decide(path, third.cookies.replace(cookie, "dm_session=gone"), third.handle, "allow");
    expect(signedOut.status).toBe(401);
  });

  it("renders a request from an unknown client instead of redirecting", async () => {
    const { cookie } = await registerAndLogin("oauth-unknown@example.com");
    const { path } = await authorizeUrl("no-such-client");
    const res = await fetchApp(path, { headers: { Cookie: cookie } });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });
});

describe("MCP", () => {
  it("lists its tools", async () => {
    const { token } = await connect("mcp-tools@example.com");
    const init = (await rpc(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })) as { serverInfo: { name: string }; instructions: string };
    expect(init.serverInfo.name).toBe("dungeon-manager");
    expect(init.instructions).toContain("get_node_types");

    const { tools } = (await rpc(token, "tools/list")) as { tools: { name: string; inputSchema: { type: string } }[] };
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "create_campaign",
        "create_nodes",
        "create_scenes",
        "create_upload_url",
        "delete_campaign",
        "delete_nodes",
        "delete_scene",
        "get_asset",
        "get_campaign",
        "get_node",
        "get_node_types",
        "get_scene",
        "link_scenes",
        "list_campaigns",
        "move_nodes",
        "purge_campaign",
        "restore_campaign",
        "search",
        "unlink_scenes",
        "update_campaign",
        "update_nodes",
        "update_scene",
        "upload_asset",
      ].sort(),
    );
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
  });

  it("manages campaigns through the trash", async () => {
    const { token, cookie } = await connect("mcp-campaigns@example.com");
    const campaign = await ok(token, "create_campaign", { name: "Curse of Strahd", description: "Gothic horror" });
    expect(campaign.url).toBe(`${ORIGIN}${BASE}/campaigns/${campaign.id}`);

    // What the connector writes is what the app reads.
    const viaApi = (await (await jsonRequest("/campaigns", "GET", undefined, cookie)).json()) as { campaigns: { id: string; name: string }[] };
    expect(viaApi.campaigns).toMatchObject([{ id: campaign.id, name: "Curse of Strahd" }]);

    const renamed = await ok(token, "update_campaign", { campaign_id: campaign.id, name: "Barovia" });
    expect(renamed).toMatchObject({ name: "Barovia", description: "Gothic horror" });

    await ok(token, "delete_campaign", { campaign_id: campaign.id });
    expect(await ok(token, "list_campaigns")).toEqual([]);
    expect(await ok(token, "list_campaigns", { trashed: true })).toMatchObject([{ id: campaign.id }]);
    expect((await call(token, "get_campaign", { campaign_id: campaign.id })).isError).toBe(true);
    // Purging needs the trash first, as in the app.
    await ok(token, "restore_campaign", { campaign_id: campaign.id });
    expect((await call(token, "purge_campaign", { campaign_id: campaign.id })).isError).toBe(true);
    await ok(token, "delete_campaign", { campaign_id: campaign.id });
    await ok(token, "purge_campaign", { campaign_id: campaign.id });
    expect(await ok(token, "list_campaigns", { trashed: true })).toEqual([]);

    expect((await call(token, "create_campaign", { name: "   " })).isError).toBe(true);
  });

  it("builds a campaign's scenes and links", async () => {
    const { token, cookie } = await connect("mcp-scenes@example.com");
    const campaign = await ok(token, "create_campaign", { name: "Lost Mine" });
    const [a, b, c] = await ok(token, "create_scenes", {
      campaign_id: campaign.id,
      scenes: [{ name: "Ambush" }, { name: "Hideout" }, { name: "Town", x: 900, y: 40 }],
    });
    // Unplaced scenes do not land on top of each other.
    expect([a.x, a.y]).not.toEqual([b.x, b.y]);
    expect(c).toMatchObject({ x: 900, y: 40 });

    const [link] = await ok(token, "link_scenes", {
      campaign_id: campaign.id,
      links: [{ source: a.id, target: b.id, label: "follow the trail" }, { source: b.id, target: c.id }],
    });
    expect(link).toMatchObject({ source: a.id, target: b.id, label: "follow the trail" });

    // Linking the same pair again relabels it; the reverse direction is its own link.
    const [relabelled] = await ok(token, "link_scenes", { campaign_id: campaign.id, links: [{ source: a.id, target: b.id, label: "tracks" }] });
    expect(relabelled).toMatchObject({ id: link.id, label: "tracks" });
    await ok(token, "link_scenes", { campaign_id: campaign.id, links: [{ source: b.id, target: a.id }] });

    expect((await call(token, "link_scenes", { campaign_id: campaign.id, links: [{ source: a.id, target: a.id }] })).isError).toBe(true);
    expect((await call(token, "link_scenes", { campaign_id: campaign.id, links: [{ source: a.id, target: "nope" }] })).isError).toBe(true);

    const moved = await ok(token, "update_scene", { scene_id: a.id, name: "Goblin ambush", x: -300 });
    expect(moved).toMatchObject({ name: "Goblin ambush", x: -300, y: a.y });

    const detail = await ok(token, "get_campaign", { campaign_id: campaign.id });
    expect(detail.scenes).toHaveLength(3);
    expect(detail.links).toHaveLength(3);

    // The canvas can still save this campaign: its own save accepts exactly what the connector stored.
    const save = await jsonRequest(`/campaigns/${campaign.id}/graph`, "PUT", {
      scenes: detail.scenes.map((s: { id: string; x: number; y: number }) => ({ id: s.id, x: s.x, y: s.y })),
      links: detail.links,
    }, cookie);
    expect(save.status, await save.clone().text()).toBe(200);

    const [removed, missing] = await ok(token, "unlink_scenes", {
      campaign_id: campaign.id,
      links: [{ source: b.id, target: a.id }, { source: c.id, target: a.id }],
    });
    expect(removed.removed).toBe(true);
    expect(missing.removed).toBe(false);

    await ok(token, "delete_scene", { scene_id: b.id });
    const after = await ok(token, "get_campaign", { campaign_id: campaign.id });
    expect(after.scenes.map((s: { id: string }) => s.id).sort()).toEqual([a.id, c.id].sort());
    expect(after.links).toEqual([]);
  });

  it("creates every node type from partial data", async () => {
    const { token, cookie } = await connect("mcp-nodes@example.com");
    const { campaign, scene } = await campaignWithScene(token);

    const { created } = await ok(token, "create_nodes", {
      scene_id: scene.id,
      nodes: [
        { type: "statblock", data: { name: "Goblin", challengeRating: "1/4", hitPoints: { average: 7, hitDice: "2d6" } } },
        { type: "character", data: { name: "Sildar", class: "Fighter", level: 3 } },
        { type: "event", data: { title: "Tripwire", checks: [{ ability: "wis", skill: "perception", dc: 12, successText: "Seen", failureText: "Snap" }] } },
        { type: "music", data: { title: "Cave ambience" } },
        { type: "custom", data: { fields: [{ key: "loot", label: "Loot", kind: "text" }, { key: "gold", label: "Gold", kind: "number" }], values: { loot: "Potion" } } },
        { type: "map", x: 10, y: 20, data: { name: "Cave", grid: ["11..", ".22.", "...."] } },
        { type: "group", data: { name: "Guards", nodes: [{ type: "statblock", data: { name: "Bugbear" } }, { type: "statblock", data: { name: "Wolf" } }] } },
      ],
    });
    expect(created.map((n: { title: string }) => n.title)).toEqual(["Goblin", "Sildar", "Tripwire", "Cave ambience", "Potion", "Cave", "Guards"]);
    const positions = new Set(created.map((n: { x: number; y: number }) => `${n.x},${n.y}`));
    expect(positions.size).toBe(7);

    const { nodes } = await ok(token, "get_scene", { scene_id: scene.id });
    const byTitle = Object.fromEntries(nodes.map((n: { title: string }) => [n.title, n]));
    // Defaults fill in everything not given, and xp follows the challenge rating.
    expect(byTitle.Goblin.data).toMatchObject({ name: "Goblin", xp: 50, size: "Medium", abilities: { str: 10 }, hitPoints: { average: 7 } });
    expect(byTitle.Tripwire.data.checks[0].id).toEqual(expect.any(String));
    expect(byTitle.Potion.data.values).toEqual({ loot: "Potion", gold: null });
    expect(byTitle.Cave).toMatchObject({ x: 10, y: 20 });
    expect(byTitle.Cave.data).toMatchObject({ cols: 4, rows: 3, grid: ["11..", ".22.", "...."] });
    expect(byTitle.Cave.data.cells).toBeUndefined();
    expect(byTitle.Guards.data.nodes.map((n: { title: string }) => n.title)).toEqual(["Bugbear", "Wolf"]);

    // The app reads back a scene its own save accepts unchanged.
    const stored = (await (await jsonRequest(`/scenes/${scene.id}`, "GET", undefined, cookie)).json()) as { graph: { nodes: { type: string; data: any }[] } };
    expect(stored.graph.nodes.find((n) => n.type === "map")!.data.cells).toEqual([1, 1, 0, 0, 0, 2, 2, 0, 0, 0, 0, 0]);
    const resave = await jsonRequest(`/scenes/${scene.id}/graph`, "PUT", stored.graph, cookie);
    expect(resave.status, await resave.clone().text()).toBe(200);

    const outline = await ok(token, "get_scene", { scene_id: scene.id, detail: "outline" });
    expect(outline.nodes[0].data).toBeUndefined();
    expect(outline.nodes.find((n: { type: string }) => n.type === "group").nodes).toHaveLength(2);

    const overview = await ok(token, "get_campaign", { campaign_id: campaign.id });
    expect(overview.scenes[0].nodes.map((n: { title: string }) => n.title)).toContain("Goblin");
  });

  it("edits, moves and deletes nodes, in the scene and inside groups", async () => {
    const { token } = await connect("mcp-edit@example.com");
    const { scene } = await campaignWithScene(token);
    const { created } = await ok(token, "create_nodes", {
      scene_id: scene.id,
      nodes: [
        { type: "statblock", data: { name: "Goblin", hitPoints: { average: 7, hitDice: "2d6" } } },
        { type: "map", data: { name: "Cave", grid: ["12", "21"] } },
        { type: "group", data: { name: "Guards", nodes: [{ type: "character", data: { name: "Captain" } }] } },
      ],
    });
    const [goblin, map, group] = created;
    const captain = group.nodes[0];

    // A given field replaces the stored one; the rest stay.
    await ok(token, "update_nodes", {
      scene_id: scene.id,
      nodes: [
        { id: goblin.id, x: 500, data: { tracker: { currentHp: 3, tempHp: 0, conditions: ["prone"], concentrating: false, legendaryActionsLeft: null, legendaryResistancesLeft: null } } },
        { id: captain.id, data: { level: 5 } },
        { id: group.id, data: { name: "Gate guards" } },
      ],
    });
    const hurt = await ok(token, "get_node", { scene_id: scene.id, node_id: goblin.id });
    expect(hurt).toMatchObject({ x: 500, data: { name: "Goblin", hitPoints: { average: 7 }, tracker: { currentHp: 3, conditions: ["prone"] } } });
    const promoted = await ok(token, "get_node", { scene_id: scene.id, node_id: captain.id });
    expect(promoted).toMatchObject({ group_id: group.id, data: { name: "Captain", level: 5 } });

    // Resizing a map keeps what was painted; a new grid replaces it.
    await ok(token, "update_nodes", { scene_id: scene.id, nodes: [{ id: map.id, data: { cols: 3, rows: 1 } }] });
    expect((await ok(token, "get_node", { scene_id: scene.id, node_id: map.id })).data.grid).toEqual(["12."]);
    await ok(token, "update_nodes", { scene_id: scene.id, nodes: [{ id: map.id, data: { grid: ["1", "2", "."] } }] });
    expect((await ok(token, "get_node", { scene_id: scene.id, node_id: map.id })).data).toMatchObject({ cols: 1, rows: 3, grid: ["1", "2", "."] });

    // Invalid data names the node and the field, and nothing of the batch is saved.
    const bad = await call(token, "update_nodes", {
      scene_id: scene.id,
      nodes: [{ id: goblin.id, data: { name: "Renamed" } }, { id: captain.id, data: { level: 99 } }],
    });
    expect(bad.isError).toBe(true);
    expect(bad.data).toContain(captain.id);
    expect(bad.data).toContain("level");
    expect((await ok(token, "get_node", { scene_id: scene.id, node_id: goblin.id })).data.name).toBe("Goblin");
    expect((await call(token, "update_nodes", { scene_id: scene.id, nodes: [{ id: group.id, data: { nodes: [] } }] })).isError).toBe(true);
    expect((await call(token, "update_nodes", { scene_id: scene.id, nodes: [{ id: "nope", x: 1 }] })).isError).toBe(true);
    expect((await call(token, "update_nodes", { scene_id: scene.id, nodes: [{ id: map.id, data: { grid: ["12", "1"] } }] })).isError).toBe(true);

    // Into the group and back out.
    await ok(token, "move_nodes", { scene_id: scene.id, node_ids: [goblin.id], group_id: group.id });
    let state = await ok(token, "get_scene", { scene_id: scene.id, detail: "outline" });
    expect(state.nodes.map((n: { id: string }) => n.id)).toEqual([map.id, group.id]);
    expect(state.nodes[1].nodes.map((n: { id: string }) => n.id)).toEqual([captain.id, goblin.id]);
    expect((await call(token, "move_nodes", { scene_id: scene.id, node_ids: [group.id], group_id: group.id })).isError).toBe(true);
    await ok(token, "move_nodes", { scene_id: scene.id, node_ids: [captain.id], group_id: null });

    await ok(token, "create_nodes", { scene_id: scene.id, group_id: group.id, nodes: [{ type: "event", data: { title: "Alarm" } }] });
    expect((await call(token, "create_nodes", { scene_id: scene.id, group_id: group.id, nodes: [{ type: "group" }] })).isError).toBe(true);

    // Deleting a group takes what it holds.
    const { deleted } = await ok(token, "delete_nodes", { scene_id: scene.id, node_ids: [group.id, map.id] });
    expect(deleted.map((n: { title: string }) => n.title)).toEqual(["Gate guards", "Cave"]);
    state = await ok(token, "get_scene", { scene_id: scene.id, detail: "outline" });
    expect(state.nodes.map((n: { id: string }) => n.id)).toEqual([captain.id]);
  });

  it("keeps every change when calls on one scene overlap", async () => {
    const { token } = await connect("mcp-race@example.com");
    const { scene } = await campaignWithScene(token);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => call(token, "create_nodes", { scene_id: scene.id, nodes: [{ type: "event", data: { title: `Event ${i}` } }] })),
    );
    expect(results.map((r) => r.isError)).toEqual([false, false, false, false, false]);
    const { nodes } = await ok(token, "get_scene", { scene_id: scene.id, detail: "outline" });
    expect(nodes.map((n: { title: string }) => n.title).sort()).toEqual(["Event 0", "Event 1", "Event 2", "Event 3", "Event 4"]);
  });

  it("describes the node types", async () => {
    const { token } = await connect("mcp-types@example.com");
    const all = await ok(token, "get_node_types");
    expect(all.map((t: { type: string }) => t.type)).toEqual(["custom", "map", "statblock", "character", "event", "music", "group"]);
    const [statblock] = await ok(token, "get_node_types", { type: "statblock" });
    expect(statblock.defaults).toMatchObject({ challengeRating: "0", abilities: { str: 10 } });
    expect(statblock.schema.properties.challengeRating.enum).toContain("1/4");
    const [map] = await ok(token, "get_node_types", { type: "map" });
    expect(map.defaults.grid).toHaveLength(20);
    expect(map.defaults.cells).toBeUndefined();
  });

  it("searches names and node text", async () => {
    const { token } = await connect("mcp-search@example.com");
    const { campaign, scene } = await campaignWithScene(token, "Dragon Heist");
    await ok(token, "create_nodes", {
      scene_id: scene.id,
      nodes: [
        { type: "statblock", data: { name: "Young Red Dragon", description: "Sleeps on a hoard" } },
        { type: "event", data: { title: "Cave-in", description: "The DRAGON stirs" } },
        { type: "character", data: { name: "Volo" } },
        { type: "group", data: { name: "Cultists", nodes: [{ type: "character", data: { name: "Dragon priest" } }] } },
      ],
    });
    const found = await ok(token, "search", { query: "dragon" });
    expect(found.campaigns).toMatchObject([{ id: campaign.id }]);
    expect(found.nodes.map((n: { title: string }) => n.title).sort()).toEqual(["Cave-in", "Dragon priest", "Young Red Dragon"]);
    expect(found.nodes.find((n: { title: string }) => n.title === "Dragon priest")).toMatchObject({ group: "Cultists", scene_id: scene.id });
    expect((await ok(token, "search", { query: "cave mouth" })).scenes).toMatchObject([{ scene_id: scene.id }]);
    // A key of the stored JSON is not a match.
    expect((await ok(token, "search", { query: "hitDice" })).nodes).toEqual([]);
    expect((await ok(token, "search", { query: "dragon", campaign_id: "another" })).nodes).toEqual([]);
  });

  it("uploads files inline and through an upload address", async () => {
    const { token, cookie } = await connect("mcp-assets@example.com");
    const { scene } = await campaignWithScene(token);

    const asset = await ok(token, "upload_asset", { data_base64: PNG, content_type: "image/png" });
    expect(asset).toMatchObject({ contentType: "image/png", size: 70 });
    const viewed = await call(token, "get_asset", { asset_id: asset.id });
    expect(viewed.content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: PNG });
    expect((await call(token, "upload_asset", { data_base64: PNG })).isError).toBe(true);
    expect((await call(token, "upload_asset", { data_base64: PNG, content_type: "text/html" })).isError).toBe(true);
    expect((await call(token, "upload_asset", {})).isError).toBe(true);

    const { upload_url: uploadUrl } = await ok(token, "create_upload_url");
    expect(uploadUrl).toMatch(new RegExp(`^${ORIGIN}${BASE}/api/uploads/[0-9a-f]{64}$`));
    const path = new URL(uploadUrl).pathname;
    // No cookie, no token: the address is the permission, and it takes any number of files.
    const upload = () => fetchApp(path, { method: "POST", headers: { "Content-Type": "audio/mpeg" }, body: new Uint8Array([1, 2, 3]) });
    const first = await upload();
    expect(first.status, await first.clone().text()).toBe(201);
    const { asset: track } = (await first.json()) as { asset: { id: string; contentType: string; size: number } };
    expect(track).toMatchObject({ contentType: "audio/mpeg", size: 3 });
    expect((await upload()).status).toBe(201);
    expect((await fetchApp(path, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" })).status).toBe(415);
    expect((await fetchApp(`${BASE}/api/uploads/${"0".repeat(64)}`, { method: "POST", headers: { "Content-Type": "audio/mpeg" }, body: "x" })).status).toBe(404);
    // It uploads and nothing else.
    expect((await fetchApp(`${BASE}/api/assets/${track.id}`)).status).toBe(401);

    // The files are the user's own, and a node can use them.
    expect((await fetchApp(`${BASE}/api/assets/${track.id}`, { headers: { Cookie: cookie } })).status).toBe(200);
    await ok(token, "create_nodes", {
      scene_id: scene.id,
      nodes: [{ type: "music", data: { title: "Theme", assetId: track.id } }, { type: "character", data: { name: "Volo", portraitAssetId: asset.id } }],
    });
  });

  describe("upload_asset from a url", () => {
    afterEach(() => vi.restoreAllMocks());

    it("stores what the address serves, under the type it reports or the one given", async () => {
      const { token } = await connect("mcp-fetch@example.com");
      const png = Uint8Array.from(atob(PNG), (ch) => ch.charCodeAt(0));
      const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/portrait.png")) return new Response(png, { headers: { "Content-Type": "image/png; charset=binary" } });
        if (url.endsWith("/track")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "application/octet-stream" } });
        if (url.endsWith("/page")) return new Response("<html>", { headers: { "Content-Type": "text/html" } });
        return new Response("gone", { status: 404 });
      });

      const image = await ok(token, "upload_asset", { url: "https://example.com/portrait.png" });
      expect(image).toMatchObject({ contentType: "image/png", size: png.byteLength });
      expect(String(fetched.mock.calls[0][0])).toBe("https://example.com/portrait.png");
      expect((await call(token, "get_asset", { asset_id: image.id })).content[1].data).toBe(PNG);

      // A server that mislabels the file can be overridden; without that the type is refused.
      expect((await call(token, "upload_asset", { url: "https://example.com/track" })).isError).toBe(true);
      expect(await ok(token, "upload_asset", { url: "https://example.com/track", content_type: "audio/mpeg" })).toMatchObject({ contentType: "audio/mpeg", size: 3 });

      expect((await call(token, "upload_asset", { url: "https://example.com/page" })).isError).toBe(true);
      expect((await call(token, "upload_asset", { url: "https://example.com/missing" })).data).toContain("404");
      expect((await call(token, "upload_asset", { url: "ftp://example.com/file" })).isError).toBe(true);
      expect((await call(token, "upload_asset", { url: "not a url" })).isError).toBe(true);
      expect((await call(token, "upload_asset", { url: "https://example.com/portrait.png", data_base64: PNG })).isError).toBe(true);
    });
  });

  it("keeps accounts apart", async () => {
    const owner = await connect("mcp-owner@example.com");
    const other = await connect("mcp-other@example.com");
    const { campaign, scene } = await campaignWithScene(owner.token);
    const { created } = await ok(owner.token, "create_nodes", { scene_id: scene.id, nodes: [{ type: "event", data: { title: "Secret" } }] });
    const asset = await ok(owner.token, "upload_asset", { data_base64: PNG, content_type: "image/png" });

    for (const [name, args] of [
      ["get_campaign", { campaign_id: campaign.id }],
      ["update_campaign", { campaign_id: campaign.id, name: "Mine" }],
      ["delete_campaign", { campaign_id: campaign.id }],
      ["create_scenes", { campaign_id: campaign.id, scenes: [{ name: "X" }] }],
      ["get_scene", { scene_id: scene.id }],
      ["update_scene", { scene_id: scene.id, name: "X" }],
      ["delete_scene", { scene_id: scene.id }],
      ["create_nodes", { scene_id: scene.id, nodes: [{ type: "event" }] }],
      ["update_nodes", { scene_id: scene.id, nodes: [{ id: created[0].id, x: 1 }] }],
      ["delete_nodes", { scene_id: scene.id, node_ids: [created[0].id] }],
      ["get_asset", { asset_id: asset.id }],
    ] as const) {
      const res = await call(other.token, name, args);
      expect(res.isError, name).toBe(true);
      expect(res.data).toContain("Not found");
    }
    expect(await ok(other.token, "list_campaigns")).toEqual([]);
    expect((await ok(other.token, "search", { query: "secret" })).nodes).toEqual([]);
    expect((await ok(owner.token, "get_scene", { scene_id: scene.id })).nodes).toHaveLength(1);
  });
});
