import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";

const { LINKEDIN_CLIENT_ID: clientId, LINKEDIN_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) {
  console.error("Set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in .env first.");
  process.exit(1);
}

const REDIRECT_URI = process.env.LINKEDIN_REDIRECT_URI || "http://localhost:8765/callback";
const PORT = Number(new URL(REDIRECT_URI).port);
const ENV_FILE = new URL("../.env", import.meta.url);
const oauthState = randomUUID();

const authUrl = new URL("https://www.linkedin.com/oauth/v2/authorization");
authUrl.search = new URLSearchParams({
  response_type: "code",
  client_id: clientId,
  redirect_uri: REDIRECT_URI,
  scope: "openid profile w_member_social",
  state: oauthState,
});

async function exchangeCode(code) {
  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Token exchange failed: ${JSON.stringify(body)}`);
  return body;
}

async function fetchMemberId(accessToken) {
  const res = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`userinfo failed: ${JSON.stringify(body)}`);
  return body;
}

async function updateEnvFile(values) {
  let text = await readFile(ENV_FILE, "utf8").catch(() => "");
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    text = pattern.test(text) ? text.replace(pattern, line) : `${text.trimEnd()}\n${line}\n`;
  }
  await writeFile(ENV_FILE, text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT_URI);
  if (url.pathname !== new URL(REDIRECT_URI).pathname) return res.writeHead(404).end();

  try {
    if (url.searchParams.get("error")) {
      throw new Error(`${url.searchParams.get("error")}: ${url.searchParams.get("error_description")}`);
    }
    if (url.searchParams.get("state") !== oauthState) throw new Error("OAuth state mismatch");

    const token = await exchangeCode(url.searchParams.get("code"));
    const me = await fetchMemberId(token.access_token);
    const values = {
      LINKEDIN_ACCESS_TOKEN: token.access_token,
      LINKEDIN_PERSON_URN: `urn:li:person:${me.sub}`,
      LINKEDIN_TOKEN_EXPIRES_AT: new Date(Date.now() + token.expires_in * 1000).toISOString(),
    };
    await updateEnvFile(values);

    res.end("LinkedIn connected. You can close this tab.");
    console.log(`Connected as ${me.name}. Saved token to .env (expires ${values.LINKEDIN_TOKEN_EXPIRES_AT}).`);
    console.log("\nIf this runs on GitHub Actions, update the repo secrets:");
    for (const key of Object.keys(values)) console.log(`  gh secret set ${key} --body "$(grep ^${key}= .env | cut -d= -f2-)"`);
  } catch (err) {
    res.writeHead(500).end(err.message);
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});

server.listen(PORT, () => {
  console.log(`Opening LinkedIn sign-in. If the browser doesn't open, visit:\n${authUrl}\n`);
  exec(`open "${authUrl}"`);
});
