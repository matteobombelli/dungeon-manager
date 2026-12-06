import { AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { APP_BASE } from "../../shared/api";
import { sessionUser } from "../auth/session";
import type { McpProps } from "../mcp/server";
import { oauthHelpers } from "../oauth";

// GET authorize shows a consent page for the signed-in user (or sends them to log in first); POST,
// submitted from that page, grants or denies. The authorization request is kept server-side between
// the two: the form only carries a handle that works once, in the browser that opened the page.

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  headers.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:1rem;background:light-dark(#fff,#17171b);color:light-dark(#1b1b1f,#ececf1)}
main{max-width:24rem;display:flex;flex-direction:column;gap:.75rem;padding:1.5rem;border:1.5px solid light-dark(#e1e1e8,#33333d);border-radius:12px}
h1{font-size:1.2rem;margin:0}p{margin:0}.muted{color:light-dark(#6b6b76,#9a9aa6);font-size:.875rem}
form{display:flex;gap:.5rem;justify-content:flex-end}
button{font:inherit;padding:.45rem .9rem;border-radius:12px;border:1.5px solid light-dark(#e1e1e8,#33333d);background:transparent;color:inherit;cursor:pointer}
button[value=allow]{background:light-dark(#3b6fd6,#7fa6f0);border-color:transparent;color:light-dark(#fff,#17171b)}
</style></head><body><main>${body}</main></body></html>`,
    { status, headers },
  );
}

function failed(message: string, status = 400): Response {
  return page("Authorization failed", `<h1>Authorization failed</h1><p>${escape(message)}</p>`, status);
}

function consentBody(details: ConsentDescription, handle: string, email: string): string {
  // A registered client names itself; only a metadata-document client's domain is verified.
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>"
    : "";
  return `<h1>Allow ${escape(details.clientName)}?</h1>
<p>It will be able to read and change everything in your Dungeon Manager account: campaigns, scenes, nodes and uploaded files, including deleting them.</p>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>. Only allow it if you started this from there.</p>
${loopback}<p class="muted">Signed in as ${escape(email)}</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}"><button name="decision" value="deny">Deny</button><button name="decision" value="allow">Allow</button></form>`;
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = oauthHelpers(request, env);
  if (!oauth) return failed("Not available on this address.", 404);
  const url = new URL(request.url);
  try {
    if (request.method === "POST") {
      // The session cookie is SameSite=Lax, so a cross-site POST arrives without it; the handle
      // is bound to this browser on top of that.
      const user = await sessionUser(request, env.DB);
      if (!user) return failed("You are no longer signed in. Start again from the app you were connecting.", 401);
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "allow") {
        const denied = await oauth.denyConsent(request, handle);
        denied.headers.set("Location", denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: user.id,
        metadata: {},
        scope: approved.request.scope,
        props: { userId: user.id } satisfies McpProps,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    if (request.method !== "GET") return failed("Method not allowed.", 405);

    const oauthRequest = await oauth.parseAuthRequest(request);
    const user = await sessionUser(request, env.DB);
    if (!user) {
      const login = new URL(`${APP_BASE}/login`, url.origin);
      login.searchParams.set("next", url.pathname + url.search);
      return Response.redirect(login.toString(), 302);
    }
    const details = await oauth.describeConsent(oauthRequest);
    const consent = await oauth.beginConsent(oauthRequest);
    return page("Allow access", consentBody(details, consent.handle, user.email), 200, consent.headers);
  } catch (error) {
    // Only an error that validated the client's redirect URI may send the browser back to it.
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return failed(error.description);
    if (error instanceof CimdFetchError) return failed("This app could not be verified.");
    throw error;
  }
}
