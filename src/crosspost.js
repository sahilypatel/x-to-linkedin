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
const REWRITE_PROMPT_FILE = new URL("./linkedin-prompt.md", import.meta.url);
const FX_API = "https://api.fxtwitter.com/2";

// Cadence. Set MIN_HOURS_BETWEEN_POSTS=0 and SETTLE_HOURS=0 to post every X post right away.
const HOUR = 3_600_000;
const MIN_GAP_MS = Number(env.MIN_HOURS_BETWEEN_POSTS || 20) * HOUR;
const SETTLE_MS = Number(env.SETTLE_HOURS || 6) * HOUR;
const QUEUE_MAX_MS = Number(env.QUEUE_MAX_HOURS || 48) * HOUR;
const REWRITE = env.REWRITE !== "0";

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

const hasAi = () => Boolean(env.XAI_API_KEY || env.OPENAI_API_KEY);

// Sends the prompt file, the caption and the images to OpenAI or xAI and returns the reply text.
async function askAi(promptFile, caption, photos, model) {
  const provider = env.XAI_API_KEY
    ? { url: "https://api.x.ai/v1/chat/completions", key: env.XAI_API_KEY, model: model || "grok-4.3" }
    : { url: "https://api.openai.com/v1/chat/completions", key: env.OPENAI_API_KEY, model: model || "gpt-5.4-mini" };
  const res = await fetch(provider.url, {
    method: "POST",
    headers: { authorization: `Bearer ${provider.key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: "system", content: await readFile(promptFile, "utf8") },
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
  return (await res.json()).choices?.[0]?.message?.content?.trim() ?? "";
}

async function documentTitle(caption, photos) {
  const fallback = captionTitle(caption);
  if (!hasAi()) return fallback;

  try {
    const title = (await askAi(TITLE_PROMPT_FILE, caption, photos, env.TITLE_MODEL)).replace(/^["']|["']$/g, "");
    if (!title || title.length > 80) throw new Error(`unusable title: ${title}`);
    return title;
  } catch (err) {
    console.log(`Title generation failed (${err.message}); using "${fallback}"`);
    return fallback;
  }
}

// Rebuilds the X post for LinkedIn (rules in src/linkedin-prompt.md).
// Returns null when the post doesn't belong on LinkedIn. Falls back to the X text if anything goes wrong.
async function linkedinText(caption, photos) {
  if (!REWRITE || !hasAi() || !caption.trim()) return caption;

  try {
    const text = await askAi(REWRITE_PROMPT_FILE, caption, photos, env.REWRITE_MODEL);
    if (text === "SKIP") return null;
    const limit = Math.min(LINKEDIN_MAX_CHARS, Math.max(3 * caption.length, 400));
    if (!text || text.length > limit) throw new Error(`unusable rewrite (${text.length} chars, limit ${limit})`);
    return text;
  } catch (err) {
    console.log(`Rewrite failed (${err.message}); using the X text`);
    return caption;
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

// Returns false when the post was skipped as not right for LinkedIn.
// `force` (hand-picked posts) posts the X text instead of skipping. `text` is used as-is.
async function crosspost(t, { title, text, force = false } = {}) {
  const caption = t.text ?? "";
  const photos = t.media?.photos ?? [];
  text ??= await linkedinText(caption, photos);
  if (text === null && !force) {
    console.log(`Skipping ${t.url} (doesn't fit LinkedIn)`);
    return false;
  }
  const commentary = toCommentary(text ?? caption);
  const images = await Promise.all(photos.map((p) => download(p.url)));
  if (images.length > 1) {
    title ??= await documentTitle(caption, photos);
    if (isLowercase(caption)) title = title.toLowerCase();
  }

  if (DRY_RUN) {
    console.log(`\n[dry run] ${t.url}`);
    console.log(`  X text (${caption.length} chars):\n    ${caption.replace(/\n/g, "\n    ")}`);
    console.log(`  LinkedIn text (${commentary.length} chars):\n    ${commentary.replace(/\n/g, "\n    ")}`);
    if (images.length === 1) console.log(`  + single image (${photos[0].width}x${photos[0].height})`);
    if (images.length > 1) {
      await mkdir(OUT_DIR, { recursive: true });
      const file = new URL(`${t.id}.pdf`, OUT_DIR);
      await writeFile(file, await imagesToPdf(images));
      console.log(`  + PDF document "${title}" with ${images.length} pages -> ${file.pathname}`);
    }
    return true;
  }

  let media;
  if (images.length === 1) {
    media = { id: await uploadAsset("images", images[0]), ...(photos[0].altText && { altText: photos[0].altText }) };
  } else if (images.length > 1) {
    media = { id: await uploadAsset("documents", await imagesToPdf(images)), title };
  }
  const postId = await createPost(commentary, media);
  console.log(`Posted ${t.url} -> https://www.linkedin.com/feed/update/${postId}`);
  return true;
}

// Saves on X are the best sign a post is worth bringing to LinkedIn, so bookmarks and reposts count double.
const xScore = (t) => (t.likes ?? 0) + 2 * (t.bookmarks ?? 0) + 2 * (t.reposts ?? 0);

// State saved by a different account (e.g. a copied repo) is ignored.
async function loadState() {
  const state = JSON.parse(await readFile(STATE_FILE, "utf8").catch(() => "{}"));
  const fresh = { handle: HANDLE, lastSeenId: null, scheduled: [] };
  return { queue: [], lastPostedAt: null, ...(state.handle === HANDLE ? state : fresh) };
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
  const markPosted = async () => {
    posted++;
    state.lastPostedAt = new Date().toISOString();
    await saveState(state);
  };

  // Hand-picked older posts: { "tweetId": "...", "at": "<ISO time>", "title"?: "PDF title", "text"?: "exact LinkedIn text" }
  for (const item of [...(state.scheduled ?? [])]) {
    if (posted >= MAX_POSTS_PER_RUN) break;
    if (Date.parse(item.at) > Date.now()) continue;
    await crosspost(await fetchPost(item.tweetId), { title: item.title, text: item.text, force: true });
    state.scheduled = state.scheduled.filter((s) => s !== item);
    await markPosted();
  }

  const own = (await fetchRecentPosts())
    .filter(isOwnPost)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (!own.length) return console.log("No recent posts found.");

  if (!state.lastSeenId) {
    state.lastSeenId = own.at(-1).id;
    await saveState(state);
    return console.log(`Initialized. Only posts newer than ${own.at(-1).url} will be cross-posted.`);
  }

  // New X posts wait in a queue. LinkedIn gets the best one once the gap since the last LinkedIn post has passed.
  const fresh = own.filter((t) => BigInt(t.id) > BigInt(state.lastSeenId));
  for (const t of fresh) {
    const reason = skipReason(t);
    if (reason) console.log(`Skipping ${t.url} (${reason})`);
    else state.queue.push({ id: t.id, at: (t.created_timestamp ?? Date.now() / 1000) * 1000 });
    state.lastSeenId = t.id;
  }
  const now = Date.now();
  state.queue = state.queue.filter((q) => now - q.at < QUEUE_MAX_MS);
  await saveState(state);
  if (fresh.length) console.log(`Queued ${state.queue.length} post(s).`);

  const sinceLast = now - (Date.parse(state.lastPostedAt ?? "") || 0);
  if (sinceLast < MIN_GAP_MS) {
    return console.log(`Last LinkedIn post was ${(sinceLast / HOUR).toFixed(1)}h ago. Waiting for ${MIN_GAP_MS / HOUR}h.`);
  }

  const settled = state.queue.filter((q) => now - q.at >= SETTLE_MS);
  // A deleted post can't be fetched; it drops out of the queue below.
  const fetched = await Promise.all(settled.map((q) => fetchPost(q.id).catch(() => null)));
  const gone = settled.filter((_, i) => !fetched[i]).map((q) => q.id);
  state.queue = state.queue.filter((q) => !gone.includes(q.id));
  const candidates = fetched.filter(Boolean).sort((a, b) => xScore(b) - xScore(a));
  for (const t of candidates) {
    if (posted >= MAX_POSTS_PER_RUN) break;
    const ok = await crosspost(t);
    state.queue = state.queue.filter((q) => q.id !== t.id);
    if (ok) await markPosted();
    else await saveState(state);
  }
  if (!candidates.length) console.log("Nothing ready to post.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
