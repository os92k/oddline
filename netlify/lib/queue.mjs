// Scheduling queue for Instagram and TikTok (neither has native scheduling in its API).
// Posts wait here as JSON in Netlify Blobs; a function that runs every minute publishes what is due.
import { getStore } from "@netlify/blobs";
import { igPublish } from "./instagram.mjs";
import { ttPublish } from "./tiktok.mjs";
import { siteUrl } from "./auth-store.mjs";
import { bufferEnabled, bufferMax, channelPosts, uploadVideo, createTikTokPost } from "./buffer.mjs";

// TikTok posts marked via "buffer" wait here until the feeder hands them to Buffer.
export const viaBuffer = (p) => p.platform === "tiktok" && p.payload?.via === "buffer";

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
  if (p.status === "in_buffer") throw new Error("Already handed to Buffer. Delete it in Buffer (publish.buffer.com) instead.");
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
    if (p.status === "scheduled" && viaBuffer(p)) continue; // the Buffer feeder sends these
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
    // Never confirmed by Buffer after 30 days (deleted there?): stop tracking it.
    else if (p.status === "in_buffer" && new Date(p.updatedAt || p.createdAt).getTime() < old) await updatePost(p.id, { status: "published", error: "Not confirmed by Buffer; check TikTok." });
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
    if (viaBuffer(post)) {
      const result = await pushToBuffer(post, save);
      await updatePost(id, { status: "in_buffer", result, error: null, finishedAt: new Date().toISOString() });
      return "in_buffer";
    }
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

// ---------- Buffer (TikTok) ----------

// Upload the video to Buffer and schedule it there. Its time: publishAt, or 5 minutes from now
// if that has passed (for example it waited here because Buffer was full).
async function pushToBuffer(post, save) {
  const p = post.payload || {};
  let assetId = post.state?.assetId;
  if (!assetId) {
    assetId = await uploadVideo(p.mediaUrl);
    await save({ assetId });
  }
  const soonest = Date.now() + 5 * 60_000;
  const at = post.publishAt && new Date(post.publishAt).getTime() > soonest ? post.publishAt : new Date(soonest).toISOString();
  const b = await createTikTokPost({ text: p.caption, assetId, dueAt: at, coverTimestampMs: p.coverTimestampMs });
  return { bufferPostId: b.id, bufferDueAt: b.dueAt || at, url: null, note: "Scheduled in Buffer; Buffer publishes it to TikTok." };
}

// Runs every BUFFER_CHECK_MINUTES (and right after a new TikTok post is queued). One Buffer call:
// 1. posts Buffer has published (or failed) are marked here, 2. Buffer is topped up to bufferMax().
// True when a post handed to Buffer reached its time (+3 min) after the last Buffer check,
// so the scheduler checks right away instead of waiting for the regular interval.
export async function bufferPostJustDue() {
  const now = Date.now();
  const handed = (await listPosts({ platform: "tiktok" })).filter((p) => p.status === "in_buffer" && p.result?.bufferDueAt);
  if (!handed.length) return false;
  const last = (await store().get("meta:lastBufferFeed", { type: "json" }))?.t || 0;
  return handed.some((p) => {
    const ready = new Date(p.result.bufferDueAt).getTime() + 3 * 60_000;
    return ready <= now && ready > last && now - ready < 6 * 3600_000;
  });
}

export async function feedBuffer(origin) {
  if (!bufferEnabled()) return "Buffer is off (set BUFFER_API_KEY).";
  await store().setJSON("meta:lastBufferFeed", { t: Date.now() });
  const all = (await listPosts({ platform: "tiktok" })).filter(viaBuffer);
  const waiting = all.filter((p) => p.status === "scheduled");
  const handed = all.filter((p) => p.status === "in_buffer");
  const busy = all.filter((p) => p.status === "processing").length;
  if (!waiting.length && !handed.length) return "Nothing waiting for Buffer.";

  const remote = await channelPosts();
  const byId = Object.fromEntries(remote.map((r) => [r.id, r]));
  let published = 0, failed = 0;
  for (const p of handed) {
    const r = byId[p.result?.bufferPostId];
    if (r?.status === "sent") { await updatePost(p.id, { status: "published" }); published++; }
    else if (r?.status === "error") { await updatePost(p.id, { status: "failed", error: "Buffer could not publish it to TikTok. Open Buffer to see why." }); failed++; }
  }
  const inBuffer = remote.filter((r) => r.status === "scheduled").length + busy;
  const room = Math.max(0, bufferMax() - inBuffer);
  const next = waiting.slice(0, room);
  const results = await Promise.allSettled(next.map((p) => dispatch(p.id, origin)));
  for (const r of results) if (r.status === "rejected") console.error("buffer dispatch failed:", r.reason?.message);
  return `Buffer: ${inBuffer}/${bufferMax()} queued, sent ${next.length} more, ${waiting.length - next.length} still waiting here. Marked ${published} published, ${failed} failed.`;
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
