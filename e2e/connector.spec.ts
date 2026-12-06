import { PASSWORD, expect, registerViaApi, test } from "./fixtures";

// The MCP connector's sign-in, as a client such as Claude drives it: register, send the browser to
// the consent page (through the login form when signed out), take the code from the redirect,
// trade it for a token and call the server with it.

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Nothing listens here; the test only reads the address the browser is sent to.
const CALLBACK = "http://127.0.0.1:59999/callback";

test("an MCP client connects through login and consent, then calls a tool", async ({ page, browser, baseURL }) => {
  const ctx = await browser.newContext();
  const email = await registerViaApi(ctx.request);
  await ctx.close();

  const registration = await page.request.post("oauth/register", {
    data: { client_name: "E2E client", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" },
  });
  expect(registration.status(), await registration.text()).toBe(201);
  const { client_id: clientId } = await registration.json();

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
    code_challenge_method: "S256",
    state: "e2e",
    resource: `${baseURL}mcp`,
  });

  // Signed out: the consent page hands over to the login form and comes back afterwards.
  await page.goto(`authorize?${query}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();

  await expect(page.getByRole("heading", { name: "Allow E2E client?" })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await expect(page.getByText("This sends access to an app on your computer.")).toBeVisible();

  const redirected = page.waitForRequest((req) => req.url().startsWith(CALLBACK));
  await page.getByRole("button", { name: "Allow" }).click();
  const callback = new URL((await redirected).url());
  expect(callback.searchParams.get("state")).toBe("e2e");
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokens = await page.request.post("oauth/token", {
    form: { grant_type: "authorization_code", code: code!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier },
  });
  expect(tokens.status(), await tokens.text()).toBe(200);
  const { access_token: accessToken } = await tokens.json();

  const call = await page.request.post("mcp", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_campaign", arguments: { name: "From an agent" } } },
  });
  expect(call.status(), await call.text()).toBe(200);
  expect(await call.text()).toContain("From an agent");

  // What the agent made is in the signed-in user's app.
  await page.goto("campaigns");
  await expect(page.getByText("From an agent")).toBeVisible();
});

test("the consent page refuses a request from an unregistered client", async ({ page, loggedIn }) => {
  void loggedIn;
  const res = await page.goto(`authorize?response_type=code&client_id=nobody&redirect_uri=${encodeURIComponent(CALLBACK)}`);
  expect(res?.status()).toBe(400);
  await expect(page.getByRole("heading", { name: "Authorization failed" })).toBeVisible();
});
