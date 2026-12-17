// Scheduling queue for Instagram and TikTok (neither has native scheduling in its API).
// Posts wait here as JSON in Netlify Blobs; a function that runs every minute publishes what is due.
import { getStore } from "@netlify/blobs";
import { igPublish } from "./instagram.mjs";
import { ttPublish } from "./tiktok.mjs";
import { siteUrl } from "./auth-store.mjs";

const store = () => getStore({ name: "oddline-queue", consistency: "strong" });
const key = (id) => `post:${id}`;
const LOCK_MS = 14 * 60_000; // a background run lasts at most 15 minutes
const MAX_ATTEMPTS = 3;

export async function createPost({ platform, kind, publishAt, payload }) {
  const id = "q" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const post = {
    id, platform, kind, status: "scheduled",
    publishAt: publishAt ? new Date(publishAt).toISOString() : null,
    createdAt: new Date().toISOString(), attempts: 0, payload, state: {}, error: null, result: null,
  };
  await store().setJSON(key(id), post);
  return post;
}

export const getPost = async (id) => (await store().get(key(id), { type: "json" })) ?? null;

export async function listPosts({ platform, status } = {}) {
  const { blobs } = await store().list({ prefix: "post:" });
  const all = (await Promise.all(blobs.map((b) => store().get(b.key, { type: "json" })))).filter(Boolean);
  return all
    .filter((p) => (!platform || p.platform === platform) && (!status || p.status === status))
    .sort((a, b) => (a.publishAt || a.createdAt).localeCompare(b.publishAt || b.createdAt));
}

export async function updatePost(id, patch) {
  const p = await getPost(id);
  if (!p) throw new Error(`No queued post with id ${id}`);
  const next = { ...p, ...patch, updatedAt: new Date().toISOString() };
  await store().setJSON(key(id), next);
  return next;
}

export async function cancelPost(id) {
  const p = await getPost(id);
  if (!p) throw new Error(`No queued post with id ${id}`);
  if (p.status === "published") throw new Error("Already published. Delete it in the app itself.");
  if (p.status === "processing") throw new Error("It is being published right now and cannot be canceled.");
  return updatePost(id, { status: "canceled" });
}

export async function reschedule(id, publishAt) {
  const p = await getPost(id);
  if (!p) throw new Error(`No queued post with id ${id}`);
  if (!["scheduled", "failed", "canceled"].includes(p.status)) throw new Error(`Cannot reschedule a post that is ${p.status}`);
  return updatePost(id, { status: "scheduled", publishAt: new Date(publishAt).toISOString(), error: null, state: {}, attempts: 0 });
}

// A post is due when scheduled time has passed, or a previous run crashed mid-way (lock expired).
export async function dueIds() {
  const now = Date.now();
  const out = [];
  for (const p of await listPosts()) {
    if (p.status === "scheduled" && (!p.publishAt || new Date(p.publishAt).getTime() <= now)) out.push(p.id);
    else if (p.status === "processing" && p.lockUntil < now && p.attempts < MAX_ATTEMPTS) out.push(p.id);
    else if (p.status === "processing" && p.lockUntil < now) await updatePost(p.id, { status: "failed", error: "Publishing run stopped unexpectedly. Use queue_retry to try again." });
  }
  return out;
}

export async function cleanup() {
  const old = Date.now() - 30 * 86400_000;
  for (const p of await listPosts()) {
    if (["published", "canceled", "failed"].includes(p.status) && new Date(p.updatedAt || p.createdAt).getTime() < old) await store().delete(key(p.id));
  }
}

// Take the post for this run; the conditional write makes sure only one run wins.
async function claim(id) {
  const s = store();
  const m = await s.getWithMetadata(key(id), { type: "json" });
  const p = m?.data;
  if (!p) return null;
  const ok = (p.status === "scheduled") || (p.status === "processing" && p.lockUntil < Date.now());
  if (!ok) return null;
  const next = { ...p, status: "processing", lockUntil: Date.now() + LOCK_MS, attempts: p.attempts + 1, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const r = await s.setJSON(key(id), next, { onlyIfMatch: m.etag });
  return r && r.modified === false ? null : next;
}

export async function processPost(id) {
  const post = await claim(id);
  if (!post) return "skipped";
  const save = async (state) => {
    post.state = { ...post.state, ...state };
    await updatePost(id, { state: post.state });
  };
  try {
    const result =
      post.platform === "instagram"
        ? await igPublish(post.kind, post.payload, post.state || {}, save)
        : await ttPublish(post.payload, post.state || {}, save);
    await updatePost(id, { status: "published", result, error: null, finishedAt: new Date().toISOString() });
    return "published";
  } catch (e) {
    await updatePost(id, { status: "failed", error: e.message, finishedAt: new Date().toISOString() });
    return "failed";
  }
}

// Hand a post to the background function (15 minute limit instead of 10 seconds).
export async function dispatch(id, origin) {
  const base = siteUrl(origin);
  const res = await fetch(`${base}/.netlify/functions/publish-background`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-queue-key": (process.env.MCP_SECRET || "").trim() },
    body: JSON.stringify({ id }),
  });
  if (res.status >= 400) throw new Error(`Could not start the publisher (${res.status}). Set SITE_URL in Netlify to your site address.`);
}
