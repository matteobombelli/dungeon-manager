import { OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { APP_BASE } from "../shared/api";
import { handleMcp, type McpProps } from "./mcp/server";

// The MCP connector's OAuth 2.1 side. Everything lives under the app's own path, because the host
// is shared with other apps: the issuer is <origin>/projects/dungeon-manager, so its discovery
// documents sit at /.well-known/oauth-authorization-server/projects/dungeon-manager and
// /.well-known/oauth-protected-resource/projects/dungeon-manager/mcp (both routed here in
// wrangler.jsonc), and never at the bare /.well-known paths that would speak for the whole host.

export const MCP_PATH = `${APP_BASE}/mcp`;
export const AUTHORIZE_PATH = `${APP_BASE}/authorize`;
const OAUTH_PREFIX = `${APP_BASE}/oauth/`;
const AS_METADATA_PATH = `/.well-known/oauth-authorization-server${APP_BASE}`;
const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;
// Where a client that appends rather than inserts the well-known segment looks.
const AS_METADATA_ALIASES = [`${APP_BASE}/.well-known/oauth-authorization-server`, `${APP_BASE}/.well-known/openid-configuration`];

const CONNECTION_IDLE_SECONDS = 90 * 24 * 60 * 60;

interface OAuth {
  authorizationServer: OAuthAuthorizationServer<Env>;
  resourceServer: OAuthResourceServer<Env, McpProps>;
}

// The issuer has to be spelled out, and it follows the origin the Worker is reached on: the
// production host, or localhost under `wrangler dev`. One pair per origin, built on first use.
const byOrigin = new Map<string, OAuth | null>();

function oauthFor(origin: string): OAuth | null {
  let oauth = byOrigin.get(origin);
  if (oauth !== undefined) return oauth;
  try {
    const issuer = `${origin}${APP_BASE}`;
    const resource = `${origin}${MCP_PATH}`;
    const authorizationServer = new OAuthAuthorizationServer<Env>({
      issuer,
      resources: [resource],
      clientRegistrationEndpoint: `${OAUTH_PREFIX}register`,
      clientIdMetadataDocumentEnabled: true,
      // A connector in use stays connected; one left idle this long has to be approved again.
      refreshTokenIdleTTL: CONNECTION_IDLE_SECONDS,
    });
    const resourceServer = new OAuthResourceServer<Env, McpProps>({
      resourceMetadata: { resource, authorization_servers: [issuer], resource_name: "Dungeon Manager" },
      validateToken: (env) => (res, token) => authorizationServer.validateToken<McpProps>(res, token, env),
      handler: { fetch: (request, env, ctx) => handleMcp(request, env, ctx.props) },
    });
    oauth = { authorizationServer, resourceServer };
  } catch (err) {
    // An origin OAuth cannot be served on (plain http that is not loopback): the app still works.
    console.warn(`MCP connector disabled on ${origin}:`, err);
    oauth = null;
  }
  byOrigin.set(origin, oauth);
  return oauth;
}

export function oauthHelpers(request: Request, env: Env) {
  return oauthFor(new URL(request.url).origin)?.authorizationServer.getOAuthApi(env) ?? null;
}

/** Answers the token, registration, discovery and MCP endpoints; null for any other path. */
export function handleOAuth(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | null {
  const url = new URL(request.url);
  const { pathname } = url;
  const isResource = pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`) || pathname === RESOURCE_METADATA_PATH;
  const isAlias = AS_METADATA_ALIASES.includes(pathname);
  if (!isResource && !isAlias && pathname !== AS_METADATA_PATH && !pathname.startsWith(OAUTH_PREFIX)) return null;

  const oauth = oauthFor(url.origin);
  if (!oauth) return Promise.resolve(new Response("Not found", { status: 404 }));
  if (isResource) return oauth.resourceServer.fetch(request, env, ctx);
  if (isAlias) {
    return oauth.authorizationServer.fetch(new Request(new URL(AS_METADATA_PATH, url), request), env, ctx);
  }
  return oauth.authorizationServer.fetch(request, env, ctx);
}

/** Daily: drops expired and orphaned grants and tokens from the OAuth KV namespace. */
export async function purgeOAuth(env: Env): Promise<void> {
  // Any origin's pair does: the stored records do not depend on it.
  const oauth = oauthFor("https://apps.matteob.dev");
  await oauth?.authorizationServer.purgeExpiredData(env);
}
