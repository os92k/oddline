// Buffer bridge for TikTok. TikTok won't approve a personal app, so TikTok posts go out through
// Buffer (already approved by TikTok). ODDLINE keeps the full queue; Buffer only ever holds
// BUFFER_MAX_QUEUED posts (free plan: 10 per channel). The feeder in queue.mjs tops it up.
//
// Buffer API: GraphQL at https://api.buffer.com, uploads at https://uploads.buffer.com (tus).
// Docs: https://developers.buffer.com
// Free plan budget: about 1,000 API requests per channel per 30 days, so we call it sparingly.

import { getStore } from "@netlify/blobs";

const API = "https://api.buffer.com";
const UP = "https://uploads.buffer.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const s = (v) => JSON.stringify(String(v)); // safe GraphQL string literal

const apiKey = () => (process.env.BUFFER_API_KEY || "").trim();
export const bufferEnabled = () => !!apiKey() && process.env.TIKTOK_VIA_BUFFER !== "false";
export const bufferMax = () => Math.max(1, Number(process.env.BUFFER_MAX_QUEUED || 10));

async function gql(query) {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey()}` },
    body: JSON.stringify({ query }),
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw new Error(`Buffer API ${r.status}: API key is wrong or missing a permission. Make a new key at publish.buffer.com/settings/api with posts and assets read+write.`);
  if (r.status === 429) throw new Error("Buffer API limit reached (429). It will work again later.");
  if (!r.ok || d.errors?.length) throw new Error(`Buffer API ${r.status}: ${d.errors?.map((e) => e.message).join("; ") || JSON.stringify(d).slice(0, 300)}`);
  return d.data;
}

// Organization + TikTok channel. Looked up once, then saved in Blobs so cold starts don't spend
// 2 API requests each time (free budget). Set BUFFER_ORG_ID / BUFFER_TIKTOK_CHANNEL_ID to skip entirely.
const idStore = () => getStore({ name: "oddline-buffer", consistency: "strong" });
let ids = null;
export async function bufferIds() {
  if (ids) return ids;
  const saved = await idStore().get("ids", { type: "json" }).catch(() => null);
  if (saved?.org && saved?.channel && saved.key === apiKey().slice(-6)) return (ids = saved);
  let org = (process.env.BUFFER_ORG_ID || "").trim();
  if (!org) {
    const d = await gql(`query { account { organizations { id name } } }`);
    org = d.account?.organizations?.[0]?.id;
    if (!org) throw new Error("No Buffer organization found for this API key.");
  }
  let channel = (process.env.BUFFER_TIKTOK_CHANNEL_ID || "").trim();
  let name = null;
  if (!channel) {
    const d = await gql(`query { channels(input: { organizationId: ${s(org)} }) { id name displayName service isQueuePaused } }`);
    const c = (d.channels || []).find((x) => String(x.service).toLowerCase() === "tiktok");
    if (!c) throw new Error("No TikTok channel in Buffer. Connect @oddline6 in Buffer first (it may need a TikTok Business account).");
    if (c.isQueuePaused) throw new Error("The TikTok queue is paused in Buffer. Unpause it in Buffer.");
    channel = c.id;
    name = c.displayName || c.name;
  }
  ids = { org, channel, name, key: apiKey().slice(-6) }; // a new API key triggers a fresh lookup
  await idStore().setJSON("ids", ids).catch(() => {});
  return ids;
}

// One call: the TikTok channel's posts (scheduled + recent), newest due date first.
export async function channelPosts() {
  const { org, channel } = await bufferIds();
  const d = await gql(
    `query { posts(first: 50, input: { organizationId: ${s(org)}, filter: { channelIds: [${s(channel)}] }, sort: [{ field: dueAt, direction: desc }] }) { edges { node { id status dueAt } } } }`,
  );
  return (d.posts?.edges || []).map((e) => ({ ...e.node, status: String(e.node.status || "").toLowerCase() }));
}

function fileName(url) {
  const last = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
  return /\.(mp4|mov|m4v|webm|avi)$/i.test(last) ? last.slice(-120) : "oddline-video.mp4";
}

async function waitReady(assetId, org) {
  let wait = 5000;
  const t0 = Date.now();
  for (;;) {
    await sleep(wait);
    const d = await gql(`query { assets(input: { organizationId: ${s(org)}, ids: [${s(assetId)}] }) { edges { node { id status } } } }`);
    const st = String(d.assets?.edges?.[0]?.node?.status || "").toLowerCase();
    if (st === "ready") return;
    if (st === "failed") throw new Error("Buffer could not read the video. Check it is a direct MP4/MOV link.");
    if (Date.now() - t0 > 10 * 60_000) throw new Error("Buffer is still processing the video after 10 minutes.");
    wait = Math.min(wait * 2, 60_000);
  }
}

// Upload the video to Buffer (Buffer downloads it from the link). Falls back to sending the bytes.
export async function uploadVideo(url) {
  const { org } = await bufferIds();
  const name = fileName(url);
  const r = await fetch(`${UP}/uploads/url`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey()}`, Prefer: "wait=55" },
    body: JSON.stringify({ url, metadata: { name, organizationId: org } }),
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 200 && d.id) return d.id;
  if (r.status === 202 && d.id) { await waitReady(d.id, org); return d.id; }
  if (r.status !== 422) throw new Error(`Buffer upload ${r.status}: ${d.error || JSON.stringify(d).slice(0, 200)}`);

  // 422: the host refused Buffer's download. Download it ourselves and send the file (max 100 MB in one go).
  const v = await fetch(url);
  if (!v.ok) throw new Error(`Could not download the video (${v.status})`);
  const bytes = new Uint8Array(await v.arrayBuffer());
  if (bytes.byteLength > 100 * 1024 * 1024) throw new Error("Video is over 100 MB and the host blocks Buffer from downloading it. Use a host with direct links.");
  const b64 = (x) => Buffer.from(x).toString("base64");
  const u = await fetch(`${UP}/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "Tus-Resumable": "1.0.0",
      "Content-Type": "application/offset+octet-stream",
      "Upload-Length": String(bytes.byteLength),
      "Upload-Metadata": `filename ${b64(name)},organizationId ${b64(org)}`,
    },
    body: bytes,
  });
  const a = await u.json().catch(() => ({}));
  if (!u.ok || !a.id) throw new Error(`Buffer upload ${u.status}: ${a.error || JSON.stringify(a).slice(0, 200)}`);
  return a.id;
}

// Schedule the TikTok post in Buffer at an exact time.
export async function createTikTokPost({ text, assetId, dueAt, coverTimestampMs }) {
  const { channel } = await bufferIds();
  const thumb = coverTimestampMs != null ? `, metadata: { thumbnailOffset: ${Math.round(coverTimestampMs)} }` : "";
  const d = await gql(
    `mutation { createPost(input: { text: ${s(String(text || "").slice(0, 2200))}, channelId: ${s(channel)}, schedulingType: automatic, mode: customScheduled, dueAt: ${s(dueAt)}, assets: [{ video: { id: ${s(assetId)}${thumb} } }] }) { ... on PostActionSuccess { post { id dueAt } } ... on MutationError { message } } }`,
  );
  const res = d.createPost || {};
  if (!res.post?.id) throw new Error(`Buffer refused the post: ${res.message || "unknown reason"}`);
  return res.post;
}
