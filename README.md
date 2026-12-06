# Dungeon Manager

Graph-based scene builder for DnD campaigns. Live at
https://apps.matteob.dev/projects/dungeon-manager

Built with **Vite + React + TypeScript**, deployed as a single Cloudflare Worker with
static assets, a **D1** database (`dungeon-manager`), an **R2** bucket (`dungeon-manager-prod`) and
a **KV** namespace (`dungeon-manager-oauth`) for the MCP connector.

## Connect an agent

The app is also an MCP server, so an agent can read and change everything a signed-in user can.
In claude.ai or Claude Desktop, add a custom connector with the URL
`https://apps.matteob.dev/projects/dungeon-manager/mcp`; in Claude Code:

```bash
claude mcp add --transport http dungeon-manager https://apps.matteob.dev/projects/dungeon-manager/mcp
```

The client registers itself, you log in and approve on the consent page, and it can then use the
tools: `list_campaigns`, `get_campaign`, `get_scene`, `create_nodes`, `update_nodes`, `link_scenes`,
`upload_asset`, ... (see [MCP connector](#mcp-connector)).

## Develop

```bash
npm install
echo REGISTRATION_SECRET=dev-invite > .dev.vars   # invite code for registration
npm run dev      # migrate local D1 + vite build + wrangler dev: http://localhost:8787/projects/dungeon-manager/
npm run dev:ui   # vite with HMR, proxies /projects/dungeon-manager/api to wrangler dev on :8787
npm run typecheck
npm run types    # regenerate worker-configuration.d.ts after editing wrangler.jsonc or .dev.vars
```

`wrangler dev` uses local D1/R2/KV simulations under `.wrangler/state`, and runs with
`--local-upstream localhost:8787` so the Worker sees the address it is served on (the connector's
OAuth issuer follows it: locally the MCP endpoint is `http://localhost:8787/projects/dungeon-manager/mcp`). `.dev.vars` (gitignored) holds
`REGISTRATION_SECRET`, the invite code `POST api/auth/register` requires.

## Database

Migrations live in `migrations/` and are applied by migration number: `0001_init`, `0002_campaign_graph`
(scene positions and links), `0003_colors` (`scenes.color`, `nodes.color`), `0004_groups` (drops the
`edges` and `prefabs` tables), `0005_link_colors` (`scene_links.color`), `0006_campaign_trash`
(`campaigns.deleted_at`), `0007_drop_colors` (drops the three `color` columns), `0008_asset_refs`
(`asset_refs`, `assets.orphaned_at`, backfilled from the stored nodes), `0009_upload_tickets`
(`upload_tickets`, for the connector's `create_upload_url`).

```bash
npm run db:migration -- <name>   # create migrations/NNNN_<name>.sql
npm run db:migrate:local         # apply to the local simulation
```

`npm run deploy` applies pending migrations to the remote database before deploying.

## Test

```bash
npm test         # vite build + vitest run (the Workers pool needs ./dist)
npm run test:watch
```

Two Vitest projects: `unit` (`test/unit/`, plain node) and `worker` (`test/worker/`, running inside
the Workers runtime via `@cloudflare/vitest-plugin`, with migrations applied per test file and
`.dev.vars` loaded from `wrangler.jsonc`).

```bash
npx playwright install chromium   # once
npm run test:e2e                  # Playwright against wrangler dev on :8788
```

`e2e/` drives the real app in Chromium: auth, the campaigns page, the workspace (scenes, links,
every node type, groups, undo, clipboard, the map editor), the connector's sign-in (login, consent,
token, a tool call) and regressions for fixed bugs. The
Playwright web server builds the app and runs `wrangler dev` on port 8788 with a throwaway state
directory (`.wrangler/e2e-state`, wiped on each run) and its own invite code, so it never touches
the `npm run dev` database.

## Deploy

```bash
wrangler secret put REGISTRATION_SECRET   # once, before the first deploy
npm run deploy                            # vite build + remote migrations + wrangler deploy
```

## Routing

- `apps.matteob.dev` is a Cloudflare Tunnel to the home server (Caddy). A Worker route
  `apps.matteob.dev/projects/dungeon-manager*` (in `wrangler.jsonc`) intercepts only this path
  prefix; every other path on that host still reaches the tunnel.
- Vite builds with `base: /projects/dungeon-manager/` into `dist/projects/dungeon-manager/`, and
  wrangler serves `./dist` as static assets, so asset paths match request paths without rewriting.
- The Worker (`worker/index.ts`) only runs first for `/projects/dungeon-manager/api/*` and the
  connector's paths (`mcp`, `authorize`, `oauth/*`, the well-known documents; `assets.run_worker_first`).
  `GET api/health` pings D1 and R2.
- Two more routes hand the Worker the connector's OAuth discovery documents,
  `/.well-known/oauth-authorization-server/projects/dungeon-manager` and
  `/.well-known/oauth-protected-resource/projects/dungeon-manager/mcp`: the standards put them under
  the host's `/.well-known` with the app's path appended. They are exact paths, so the bare
  `/.well-known/*` of the host still reaches the tunnel.
- The `spa-404` Vite plugin emits `404.html` next to `index.html`, which Workers Assets
  (`not_found_handling: "404-page"`) serves for deep links, so the SPA router renders them.
- `DELETE api/campaigns/:id` only moves the campaign to the trash (`campaigns.deleted_at`): it drops
  out of `GET api/campaigns` and reads as missing everywhere else, scenes included, while its rows
  stay. The "Recently deleted" tab on the campaigns page lists it (`GET api/campaigns/trash`), and it
  comes back with `POST api/campaigns/:id/restore` or goes for good, scenes and all, with
  `DELETE api/campaigns/:id/permanent`. Nothing empties the trash on its own.
- A campaign is one page: `/campaigns/:id`, `/campaigns/:id/scenes/:sceneId` and
  `/campaigns/:id/scenes/:sceneId/groups/:groupId` all render the same `CampaignWorkspace`. The campaign canvas stays mounted underneath and the scene zooms in as a
  layer on top; scene graphs load lazily (prefetched on hover) and are cached for the page's life.
  `/scenes/:id` only redirects into the workspace.

## Model

A campaign is a directed graph of scenes (links such as "leads to").
Links are drawn as straight arrows between card centres that bend around any card in the way
(`route-path.ts`); a link and its reverse are drawn side by side. Each scene is a set of placed
objects with no connections between them: Map (square), Event (circle), Stat Block (hexagon),
Character (pill), Music (octagon), Custom (diamond) and Group (frame). A group holds its own
nodes inside its data (`GroupSchema`, up to 200, no groups inside groups) and opens as a third
navigation level: campaign › scene › group. Colour is not editable: every scene, node and link
takes its type's pastel (`--pastel-*` in `styles.css`), defined once for light mode and once for
dark mode with the same hue. Scene and group cards are frames: a thick border in their colour
around a miniature of the nodes inside, drawn as their shapes in their type colours
(`NodePreview`). `GET api/campaigns/:id` returns each scene's nodes without their data (`previews`)
for it; a group's miniature comes from its own data. Nodes stay where the user drops them: the
d3-force simulation only places newly added nodes, everything else is pinned. Adding a node type:
one module in `shared/nodes/`, its id in `shared/nodes/ids.ts`, one entry in `src/nodes/shapes.ts`,
and a card + editor folder registered in `src/nodes/registry.tsx`.

On the campaign canvas a link is dragged from the dot that appears on a hovered scene and dropped
anywhere on another scene. Canvas interaction is the same at every level: click selects, double-click opens (scene, group, or the map editor), dragging on empty canvas rubber-band
selects, ctrl/cmd-click toggles selection, Ctrl/Cmd+C and Ctrl/Cmd+V copy and paste nodes with
fresh ids (also across scenes and groups) or, on the campaign canvas, scenes with their nodes and
the links between them, Delete removes the selection, Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (or the
toolbar buttons) undo and redo the document's cold states (`useHistory`: moves, links,
node edits, pastes; not scene creation, deletion or renaming, which are immediate server calls), and inside a scene or a
group Escape clears the selection and then goes up one level. Wheel pans, ctrl/cmd + wheel or pinch zooms, middle or right drag pans.

Stat block, character and event editors are made of removable, collapsible sections
(`hiddenSections` on the node data; hidden sections keep their data; collapsed state is per
session). Stat blocks carry an encounter tracker (`tracker`: current and temporary HP, conditions,
concentration, legendary actions and resistances left) shown as an HP bar on the card. Custom
nodes edit their own field list (text, number, image). Music nodes play an uploaded audio file
through one `<audio>` element per campaign page.

## Assets

`POST api/assets` takes the raw file as the body with its `Content-Type`. Images (`image/png`,
`image/jpeg`, `image/webp`, `image/gif`) are capped at 10 MB, audio (`audio/mpeg`, `audio/ogg`,
`audio/wav`, `audio/x-wav`, `audio/mp4`, `audio/x-m4a`, `audio/aac`, `audio/webm`, `audio/flac`)
at 50 MB; over the cap answers 413, an unlisted type 415. `GET api/assets/:id` is owner-scoped,
immutable-cached with ETag/304, and supports byte ranges (`Accept-Ranges: bytes`, 206 with
`Content-Range`, 416 past the end) so `<audio>` can seek.

Uploads are garbage-collected. Each `PUT api/scenes/:id/graph` rewrites the scene's `asset_refs`
rows from every asset id in its node data (group children included; only the user's own assets
count), and the rows go with the scene, so with a campaign deleted for good too; a trashed campaign's
scenes still hold theirs. A daily cron (`triggers.crons` in `wrangler.jsonc`, `worker/asset-sweep.ts`)
marks assets no scene references (`orphaned_at`), clears the mark from any referenced again, and
deletes the row and the R2 object of those unreferenced for 30 days. The grace period is there
because undo history and the clipboard live in the page and can put a removed image back.

## MCP connector

`worker/oauth.ts` is an OAuth 2.1 authorization server and a protected resource in one Worker
(`@cloudflare/workers-oauth-provider`), with the issuer at the app's own path so it never speaks
for the rest of the host. Clients register themselves (dynamic registration or a Client ID Metadata
Document), `authorize` (`worker/routes/authorize.ts`) shows the signed-in user a consent page, and
the token it leads to carries the user's id. Access tokens last an hour and refresh; a connection
unused for 90 days has to be approved again. Registered clients, grants and tokens live in KV
(`OAUTH_KV`), stored by hash, and the daily cron purges what expired.

`worker/mcp/server.ts` defines the tools (`@modelcontextprotocol/server`, stateless Streamable
HTTP at `mcp`). They call the same functions as the REST routes (`worker/services/`), so the same
validation, limits and ownership checks apply:

- Campaigns: `list_campaigns`, `get_campaign`, `create_campaign`, `update_campaign`,
  `delete_campaign` (to the trash), `restore_campaign`, `purge_campaign`.
- Scenes and links: `create_scenes`, `update_scene` (rename, move), `delete_scene`, `link_scenes`
  (adds a link or relabels the one between the same two scenes), `unlink_scenes`.
- Nodes: `get_node_types` (each type's notes, defaults and JSON Schema), `get_scene`, `get_node`,
  `create_nodes`, `update_nodes`, `move_nodes` (into and out of groups), `delete_nodes`, `search`.
- Files: `upload_asset` (from a public URL, or small files inline as base64), `create_upload_url`,
  `get_asset`.

Node data is written partially: what an agent sends is laid over the type's defaults (or the
stored node) one top-level field at a time, then the whole scene is validated with the schemas the
app saves with. A map's cells travel as a `grid` of strings, one character per cell, instead of the
stored array. A node edit reads the scene, changes it and writes it back; the write only lands if
the scene's `updated_at` is still what was read (`saveSceneGraph`'s guard) and is retried otherwise,
so overlapping tool calls on one scene keep each other's work.

A tool call cannot carry a large file, so `create_upload_url` hands out `api/uploads/:ticket`: for
30 minutes that address accepts `POST`s of raw files exactly like `api/assets` does, with the ticket
standing in for the session and allowing nothing else. An agent with a shell uploads local files
there with `curl --data-binary`.

The app does not watch for changes made elsewhere: a tab that already has a campaign open shows an
agent's edits after a reload, and a scene edited in a tab that has not been reloaded is saved over
the agent's version of it.

## Structure

```
src/        React app: routes/ (pages), workspace/ (one-page campaign: three stacked layers,
            scene cache), campaign-graph/ (directed scene graph), scene-editor/ (scene document,
            NodeCanvas shared by scene and group levels), nodes/ (one folder per node type:
            shape + card + editor, EditorSection, clipboard), map-editor/, audio/ (shared
            player), physics/ (d3-force placement of new nodes), autosave/, components/,
            styles.css + graph-canvas.css
shared/     Schemas and types imported by both the worker and the app
worker/     Worker fetch handler: routes/ (REST API, consent page), services/ (the operations
            behind both the routes and the MCP tools), mcp/ (the tools), oauth.ts (the
            connector's authorization server), D1/R2/KV bindings
migrations/ D1 schema migrations
test/       unit/ (node) and worker/ (Workers runtime) Vitest projects
e2e/        Playwright end-to-end tests
wrangler.jsonc  Worker name, route, assets, D1/R2 bindings
worker-configuration.d.ts  generated by `wrangler types`
```
