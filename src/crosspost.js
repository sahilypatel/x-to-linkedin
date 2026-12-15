import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { PDFDocument } from "pdf-lib";

const env = process.env;
const HANDLE = (env.X_HANDLE ?? "").replace(/^@/, "").toLowerCase();
const DRY_RUN = env.DRY_RUN === "1";
const MAX_POSTS_PER_RUN = Number(env.MAX_POSTS_PER_RUN || 1);
const LINKEDIN_VERSION = env.LINKEDIN_VERSION || "202609";
const LINKEDIN_TOKEN = env.LINKEDIN_ACCESS_TOKEN;
const LINKEDIN_AUTHOR = env.LINKEDIN_PERSON_URN;
const LINKEDIN_MAX_CHARS = 3000;
const PDF_PAGE_WIDTH = 1080;
const STATE_FILE = new URL("../state.json", import.meta.url);
const OUT_DIR = new URL("../out/", import.meta.url);
const TITLE_PROMPT_FILE = new URL("./title-prompt.md", import.meta.url);
const FX_API = "https://api.fxtwitter.com/2";

// ---------- X (via FxTwitter, no key needed) ----------

async function fxGet(path, isValid, attempts = 4) {
  for (let i = 1; ; i++) {
    const res = await fetch(`${FX_API}${path}`, { headers: { "user-agent": "x-to-linkedin" } });
    const body = res.ok ? await res.json().catch(() => null) : null;
    if (body && isValid(body)) return body;
    if (i >= attempts) throw new Error(`FxTwitter ${path} failed (HTTP ${res.status})`);
    await sleep(1000 * 2 ** i);
  }
}

async function fetchRecentPosts() {
  const body = await fxGet(`/profile/${HANDLE}/statuses?count=20`, (b) => b.results?.length > 0);
  return body.results;
}

async function fetchPost(id) {
  const body = await fxGet(`/status/${id}`, (b) => b.status);
  return body.status;
}

const isOwnPost = (t) => t.author?.screen_name?.toLowerCase() === HANDLE && !t.reposted_by;

function skipReason(t) {
  if (t.quote) return "quote";
  if (t.replying_to) return "reply";
  if (t.poll) return "poll";
  if (t.media?.all?.some((m) => m.type !== "photo")) return "has video/gif";
  if (!t.text?.trim() && !t.media?.photos?.length) return "empty";
  return null;
}

// ---------- LinkedIn ----------

async function linkedin(method, path, body) {
  const res = await fetch(`https://api.linkedin.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${LINKEDIN_TOKEN}`,
      "linkedin-version": LINKEDIN_VERSION,
      "x-restli-protocol-version": "2.0.0",
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) {
    throw new Error("LinkedIn token is invalid or expired. Run `npm run auth` and update the secrets.");
  }
  return res;
}

async function linkedinOk(method, path, body) {
  const res = await linkedin(method, path, body);
  if (!res.ok) throw new Error(`LinkedIn ${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res;
}

// kind is "images" or "documents"
async function uploadAsset(kind, bytes) {
  const init = await linkedinOk("POST", `/rest/${kind}?action=initializeUpload`, {
    initializeUploadRequest: { owner: LINKEDIN_AUTHOR },
  });
  const { value } = await init.json();
  const urn = value.image ?? value.document;

  const upload = await fetch(value.uploadUrl, {
    method: "PUT",
    headers: { authorization: `Bearer ${LINKEDIN_TOKEN}`, "content-type": "application/octet-stream" },
    body: bytes,
  });
  if (!upload.ok) throw new Error(`LinkedIn upload of ${urn} failed: ${upload.status} ${await upload.text()}`);

  await waitUntilAvailable(kind, urn);
  return urn;
}

async function waitUntilAvailable(kind, urn) {
  for (let i = 0; i < 30; i++) {
    const res = await linkedin("GET", `/rest/${kind}/${encodeURIComponent(urn)}`);
    // Member apps can't always read assets back; give LinkedIn a moment and post anyway.
    if (res.status === 403) return sleep(5000);
    if (!res.ok) throw new Error(`LinkedIn status check for ${urn} -> ${res.status}: ${await res.text()}`);
    const { status } = await res.json();
    if (status === "AVAILABLE") return;
    if (status === "PROCESSING_FAILED") throw new Error(`LinkedIn failed to process ${urn}`);
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for LinkedIn to process ${urn}`);
}

async function createPost(commentary, media) {
  const res = await linkedinOk("POST", "/rest/posts", {
    author: LINKEDIN_AUTHOR,
    commentary,
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(media && { content: { media } }),
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  });
  return res.headers.get("x-restli-id");
}

// LinkedIn's "little text" format drops everything after an unescaped reserved character.
function toCommentary(text) {
  let out = "";
  for (const ch of text.trim()) {
    const escaped = /[\\|{}@[\]()<>#*_~]/.test(ch) ? `\\${ch}` : ch;
    if (out.length + escaped.length > LINKEDIN_MAX_CHARS - 1) return `${out}…`;
    out += escaped;
  }
  return out;
}

function isLowercase(caption) {
  const words = caption.replace(/https?:\/\/\S+/g, "").replace(/@\w+/g, "");
  return /[a-z]/.test(words) && words === words.toLowerCase();
}

function captionTitle(caption) {
  const firstLine = caption.trim().split("\n")[0].trim();
  if (!firstLine) return "Swipe →";
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

async function documentTitle(caption, photos) {
  const fallback = captionTitle(caption);
  const provider = env.XAI_API_KEY
    ? { url: "https://api.x.ai/v1/chat/completions", key: env.XAI_API_KEY, model: env.TITLE_MODEL || "grok-4.3" }
    : env.OPENAI_API_KEY
      ? { url: "https://api.openai.com/v1/chat/completions", key: env.OPENAI_API_KEY, model: env.TITLE_MODEL || "gpt-5.4-mini" }
      : null;
  if (!provider) return fallback;

  try {
    const res = await fetch(provider.url, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: "system", content: await readFile(TITLE_PROMPT_FILE, "utf8") },
          {
            role: "user",
            content: [
              { type: "text", text: `Original: ${caption.trim() || "(no caption)"}` },
              ...photos.map((p) => ({
                type: "image_url",
                image_url: { url: p.url.replace(/name=\w+/, "name=medium"), detail: "low" },
              })),
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const title = (await res.json()).choices?.[0]?.message?.content?.trim().replace(/^["']|["']$/g, "");
    if (!title || title.length > 80) throw new Error(`unusable title: ${title}`);
    return title;
  } catch (err) {
    console.log(`Title generation failed (${err.message}); using "${fallback}"`);
    return fallback;
  }
}

// ---------- Media ----------

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download ${url} failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const isPng = (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8;

async function imagesToPdf(images) {
  const pdf = await PDFDocument.create();
  for (const bytes of images) {
    if (!isPng(bytes) && !isJpeg(bytes)) throw new Error("Unsupported image format (expected JPEG or PNG)");
    const img = isPng(bytes) ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
    const height = (img.height * PDF_PAGE_WIDTH) / img.width;
    pdf.addPage([PDF_PAGE_WIDTH, height]).drawImage(img, { x: 0, y: 0, width: PDF_PAGE_WIDTH, height });
  }
  return pdf.save();
}

// ---------- Cross-posting ----------

async function crosspost(t, { title } = {}) {
  const commentary = toCommentary(t.text ?? "");
  const photos = t.media?.photos ?? [];
  const images = await Promise.all(photos.map((p) => download(p.url)));
  if (images.length > 1) {
    title ??= await documentTitle(t.text ?? "", photos);
    if (isLowercase(t.text ?? "")) title = title.toLowerCase();
  }

  if (DRY_RUN) {
    console.log(`\n[dry run] ${t.url}`);
    console.log(`  LinkedIn text (${commentary.length} chars):\n    ${commentary.replace(/\n/g, "\n    ")}`);
    if (images.length === 1) console.log(`  + single image (${photos[0].width}x${photos[0].height})`);
    if (images.length > 1) {
      await mkdir(OUT_DIR, { recursive: true });
      const file = new URL(`${t.id}.pdf`, OUT_DIR);
      await writeFile(file, await imagesToPdf(images));
      console.log(`  + PDF document "${title}" with ${images.length} pages -> ${file.pathname}`);
    }
    return;
  }

  let media;
  if (images.length === 1) {
    media = { id: await uploadAsset("images", images[0]), ...(photos[0].altText && { altText: photos[0].altText }) };
  } else if (images.length > 1) {
    media = { id: await uploadAsset("documents", await imagesToPdf(images)), title };
  }
  const postId = await createPost(commentary, media);
  console.log(`Posted ${t.url} -> https://www.linkedin.com/feed/update/${postId}`);
}

// State saved by a different account (e.g. a copied repo) is ignored.
async function loadState() {
  const state = JSON.parse(await readFile(STATE_FILE, "utf8").catch(() => "{}"));
  return state.handle === HANDLE ? state : { handle: HANDLE, lastSeenId: null, scheduled: [] };
}

async function saveState(state) {
  if (!DRY_RUN) await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function checkConfig() {
  if (!HANDLE) throw new Error("Set X_HANDLE to your X username.");
  if (DRY_RUN) return;
  if (!LINKEDIN_TOKEN || !LINKEDIN_AUTHOR) {
    throw new Error("Missing LINKEDIN_ACCESS_TOKEN or LINKEDIN_PERSON_URN. Run `npm run auth` first.");
  }
  const expiresAt = Date.parse(env.LINKEDIN_TOKEN_EXPIRES_AT ?? "");
  const daysLeft = (expiresAt - Date.now()) / 86_400_000;
  if (daysLeft < 7) {
    const msg = `LinkedIn token expires in ${Math.max(0, Math.floor(daysLeft))} days. Run \`npm run auth\` to renew it.`;
    console.log(env.GITHUB_ACTIONS ? `::warning::${msg}` : `Warning: ${msg}`);
  }
}

async function main() {
  checkConfig();

  const tweetFlag = process.argv.indexOf("--tweet");
  if (tweetFlag !== -1) {
    const t = await fetchPost(process.argv[tweetFlag + 1]);
    return crosspost(t);
  }

  const state = await loadState();
  let posted = 0;

  // Hand-picked older posts: { "tweetId": "...", "at": "<ISO time>", "title"?: "PDF title" }
  for (const item of [...(state.scheduled ?? [])]) {
    if (posted >= MAX_POSTS_PER_RUN) break;
    if (Date.parse(item.at) > Date.now()) continue;
    await crosspost(await fetchPost(item.tweetId), item.title ? { title: item.title } : {});
    posted++;
    state.scheduled = state.scheduled.filter((s) => s !== item);
    await saveState(state);
  }

  // FxTwitter 404s often. The next 15-minute run retries. Failing the job
  // here only produces a GitHub email and does not lose a post.
  let recent;
  try {
    recent = await fetchRecentPosts();
  } catch (err) {
    if (err.message.startsWith("FxTwitter ")) {
      console.log(`${err.message}. Will retry next run.`);
      return;
    }
    throw err;
  }

  const own = recent
    .filter(isOwnPost)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (!own.length) return console.log("No recent posts found.");

  if (!state.lastSeenId) {
    state.lastSeenId = own.at(-1).id;
    await saveState(state);
    return console.log(`Initialized. Only posts newer than ${own.at(-1).url} will be cross-posted.`);
  }

  const fresh = own.filter((t) => BigInt(t.id) > BigInt(state.lastSeenId));
  for (const t of fresh) {
    const reason = skipReason(t);
    if (reason) {
      console.log(`Skipping ${t.url} (${reason})`);
    } else {
      if (posted >= MAX_POSTS_PER_RUN) break;
      await crosspost(t);
      posted++;
    }
    state.lastSeenId = t.id;
    await saveState(state);
  }
  if (!fresh.length) console.log("Nothing new.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
