// Instagram API (Instagram Login) for a Business / Creator account.
import { loadAuth, saveAuth } from "./auth-store.mjs";

const V = "v23.0";
const G = `https://graph.instagram.com/${V}`;
export const IG_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
  "instagram_business_manage_comments",
  "instagram_business_manage_insights",
];
const DAY = 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function igConfigured() {
  return !!((await loadAuth("instagram")) || process.env.IG_ACCESS_TOKEN);
}

let cached = null;
async function creds() {
  if (cached && cached.expires_at - Date.now() > 10 * DAY) return cached;
  let a = await loadAuth("instagram");
  if (!a && process.env.IG_ACCESS_TOKEN) a = { access_token: process.env.IG_ACCESS_TOKEN, expires_at: Date.now() + 45 * DAY };
  if (!a) throw new Error("Instagram is not connected yet. Open the dashboard, pick the Instagram icon and press Connect.");
  // Long-lived tokens last 60 days; refresh once fewer than 10 are left.
  if (a.expires_at - Date.now() < 10 * DAY) {
    const r = await fetch(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(a.access_token)}`,
    );
    const d = await r.json().catch(() => ({}));
    if (d.access_token) a = { ...a, access_token: d.access_token, expires_at: Date.now() + (d.expires_in || 5184000) * 1000 };
    else if (a.expires_at < Date.now()) throw new Error("Instagram token expired. Reconnect Instagram from the dashboard.");
  }
  if (!a.user_id) {
    const me = await rawGet(`${G}/me`, { fields: "user_id,username" }, a.access_token);
    a = { ...a, user_id: me.user_id || me.id, username: me.username };
  }
  await saveAuth("instagram", a);
  cached = a;
  return a;
}

function explain(status, body) {
  const e = body?.error || {};
  const msg = e.message || JSON.stringify(body);
  let hint = "";
  if (e.code === 190) hint = " (Token invalid or expired. Reconnect Instagram from the dashboard.)";
  else if (e.code === 10 || e.code === 200 || /permission/i.test(msg)) hint = " (Missing permission. Reconnect Instagram and accept every permission.)";
  else if (e.code === 4 || e.code === 17 || e.code === 32) hint = " (Instagram rate limit reached. Try again later.)";
  return `Instagram API error ${status}: ${msg}${hint}`;
}

async function rawGet(url, params, token) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") u.searchParams.set(k, String(v));
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(explain(res.status, d));
  return d;
}

export async function ig(path, { method = "GET", params = {} } = {}) {
  const a = await creds();
  const url = `${G}/${path.replace(/^\//, "")}`;
  if (method === "GET") return rawGet(url, params, a.access_token);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") body.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${a.access_token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "DELETE" ? undefined : body,
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(explain(res.status, d));
  return d;
}

export async function igUserId() {
  return (await creds()).user_id;
}

// ---------- reads ----------

export const igAccount = () =>
  ig("me", { params: { fields: "user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count,biography,website" } });

export const igMedia = ({ limit = 25, after } = {}) =>
  ig("me/media", {
    params: {
      fields: "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count",
      limit,
      after,
    },
  });

export async function igMediaInsights(mediaId) {
  for (const metrics of ["reach,views,likes,comments,shares,saved,total_interactions", "reach,views"]) {
    try {
      const d = await ig(`${mediaId}/insights`, { params: { metric: metrics } });
      return Object.fromEntries((d.data || []).map((m) => [m.name, m.values?.[0]?.value ?? m.total_value?.value ?? null]));
    } catch (e) {
      if (metrics === "reach,views") throw e;
    }
  }
}

export async function igAccountInsights({ metrics, period = "day", since, until, breakdown, metricType = "total_value" }) {
  const d = await ig("me/insights", { params: { metric: metrics, period, since, until, breakdown, metric_type: metricType } });
  return d.data;
}

export const igComments = (mediaId, limit = 25) =>
  ig(`${mediaId}/comments`, { params: { fields: "id,text,username,timestamp,like_count,replies{id,text,username,timestamp}", limit } });

export const igReply = (commentId, message) => ig(`${commentId}/replies`, { method: "POST", params: { message } });
export const igHide = (commentId, hide) => ig(commentId, { method: "POST", params: { hide: hide ? "true" : "false" } });
export const igDeleteComment = (commentId) => ig(commentId, { method: "DELETE" });

// ---------- publishing ----------

async function waitFinished(containerId, timeoutMs = 9 * 60_000) {
  const t0 = Date.now();
  for (;;) {
    const s = await ig(containerId, { params: { fields: "status_code,status" } });
    if (s.status_code === "FINISHED" || s.status_code === "PUBLISHED") return;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED")
      throw new Error(`Instagram could not process the media (${s.status_code}${s.status ? ": " + s.status : ""}). Check the file is MP4/MOV (H.264 + AAC) or JPEG and the link is a direct public download.`);
    if (Date.now() - t0 > timeoutMs) throw new Error("Instagram is still processing the media after 9 minutes.");
    await sleep(5000);
  }
}

// kind: reel | image | story | carousel. `state` lets a retry resume after the container was created.
export async function igPublish(kind, p, state, save) {
  const uid = await igUserId();
  let creation = state.containerId;
  if (!creation) {
    const base = { caption: p.caption || undefined };
    let params;
    if (kind === "reel") {
      params = { ...base, media_type: "REELS", video_url: p.mediaUrl, share_to_feed: p.shareToFeed === false ? "false" : "true", cover_url: p.coverUrl, thumb_offset: p.thumbOffsetMs };
    } else if (kind === "image") {
      params = { ...base, image_url: p.mediaUrl, alt_text: p.altText };
    } else if (kind === "story") {
      params = p.mediaType === "image" ? { media_type: "STORIES", image_url: p.mediaUrl } : { media_type: "STORIES", video_url: p.mediaUrl };
    } else if (kind === "carousel") {
      const kids = [];
      for (const it of p.items) {
        const c = await ig(`${uid}/media`, {
          method: "POST",
          params: it.type === "video" ? { is_carousel_item: "true", media_type: "VIDEO", video_url: it.url } : { is_carousel_item: "true", image_url: it.url },
        });
        kids.push(c.id);
      }
      for (const k of kids) await waitFinished(k);
      params = { ...base, media_type: "CAROUSEL", children: kids.join(",") };
    } else throw new Error(`Unknown Instagram post kind: ${kind}`);
    creation = (await ig(`${uid}/media`, { method: "POST", params })).id;
    await save({ containerId: creation });
  }
  await waitFinished(creation);
  const pub = await ig(`${uid}/media_publish`, { method: "POST", params: { creation_id: creation } });
  let url = null;
  try {
    url = (await ig(pub.id, { params: { fields: "permalink" } })).permalink;
  } catch {}
  return { postId: pub.id, url };
}
