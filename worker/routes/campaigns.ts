import { CampaignCreate, CampaignUpdate, SceneCreate } from "../../shared/api";
import { CampaignGraphSchema } from "../../shared/campaign-graph";
import { requireUser } from "../auth/session";
import { json, parseJson } from "../http";
import type { Router } from "../router";
import * as campaigns from "../services/campaigns";

export function registerCampaignRoutes(r: Router): void {
  r.get("/campaigns", async (c) => {
    const user = await requireUser(c);
    return json({ campaigns: await campaigns.listCampaigns(c.env.DB, user.id) });
  });

  r.post("/campaigns", async (c) => {
    const user = await requireUser(c);
    const body = await parseJson(c.req, CampaignCreate);
    return json({ campaign: await campaigns.createCampaign(c.env.DB, user.id, body) }, 201);
  });

  // The router takes the first matching route, so this has to come before /campaigns/:id.
  r.get("/campaigns/trash", async (c) => {
    const user = await requireUser(c);
    return json({ campaigns: await campaigns.listCampaigns(c.env.DB, user.id, true) });
  });

  r.get("/campaigns/:id", async (c) => {
    const user = await requireUser(c);
    return json(await campaigns.getCampaignDetail(c.env.DB, user.id, c.params.id));
  });

  r.patch("/campaigns/:id", async (c) => {
    const user = await requireUser(c);
    const body = await parseJson(c.req, CampaignUpdate);
    return json({ campaign: await campaigns.updateCampaign(c.env.DB, user.id, c.params.id, body) });
  });

  // A delete only moves the campaign to the trash; its scenes and nodes stay until it is purged.
  r.delete("/campaigns/:id", async (c) => {
    const user = await requireUser(c);
    await campaigns.trashCampaign(c.env.DB, user.id, c.params.id);
    return new Response(null, { status: 204 });
  });

  r.post("/campaigns/:id/restore", async (c) => {
    const user = await requireUser(c);
    return json({ campaign: await campaigns.restoreCampaign(c.env.DB, user.id, c.params.id) });
  });

  r.delete("/campaigns/:id/permanent", async (c) => {
    const user = await requireUser(c);
    await campaigns.purgeCampaign(c.env.DB, user.id, c.params.id);
    return new Response(null, { status: 204 });
  });

  r.post("/campaigns/:id/scenes", async (c) => {
    const user = await requireUser(c);
    // Ownership answers before the body is read, so a campaign that is not theirs is a 404 whatever was sent.
    await campaigns.requireCampaign(c.env.DB, user.id, c.params.id);
    const body = await parseJson(c.req, SceneCreate);
    return json({ scene: await campaigns.createScene(c.env.DB, user.id, c.params.id, body) }, 201);
  });

  r.put("/campaigns/:id/graph", async (c) => {
    const user = await requireUser(c);
    await campaigns.requireCampaign(c.env.DB, user.id, c.params.id);
    const graph = await parseJson(c.req, CampaignGraphSchema);
    return json(await campaigns.saveCampaignGraph(c.env.DB, user.id, c.params.id, graph));
  });
}
