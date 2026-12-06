import { SceneUpdate } from "../../shared/api";
import { GraphSchema } from "../../shared/graph";
import { requireUser } from "../auth/session";
import { getSceneOwned, toScene } from "../db";
import { json, parseJson } from "../http";
import type { Router } from "../router";
import * as scenes from "../services/scenes";

const GRAPH_MAX_BYTES = 8 * 1024 * 1024;

export function registerSceneRoutes(r: Router): void {
  r.get("/scenes/:id", async (c) => {
    const user = await requireUser(c);
    const { scene, graph } = await scenes.loadScene(c.env.DB, user.id, c.params.id);
    return json({ scene: toScene(scene), graph });
  });

  r.patch("/scenes/:id", async (c) => {
    const user = await requireUser(c);
    // Ownership answers before the body is read, so a scene that is not theirs is a 404 whatever was sent.
    await getSceneOwned(c.env.DB, c.params.id, user.id);
    const body = await parseJson(c.req, SceneUpdate);
    return json({ scene: await scenes.updateScene(c.env.DB, user.id, c.params.id, body) });
  });

  r.delete("/scenes/:id", async (c) => {
    const user = await requireUser(c);
    await scenes.deleteScene(c.env.DB, user.id, c.params.id);
    return new Response(null, { status: 204 });
  });

  r.put("/scenes/:id/graph", async (c) => {
    const user = await requireUser(c);
    const scene = await getSceneOwned(c.env.DB, c.params.id, user.id);
    const graph = await parseJson(c.req, GraphSchema, GRAPH_MAX_BYTES);
    return json(await scenes.saveSceneGraph(c.env.DB, user.id, scene, graph));
  });
}
