// TikTok Content Posting API + Display API.
import { loadAuth, saveAuth } from "./auth-store.mjs";

const T = "https://open.tiktokapis.com/v2";
export const TT_SCOPES = ["user.info.basic", "user.info.profile", "user.info.stats", "video.list", "video.publish", "video.upload"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BYTES = 250 * 1024 * 1024;

export async function ttConfigured() {
  return !!(await loadAuth("tiktok"));
}

export function ttKeys() {
  const key = process.env.TIKTOK_CLIENT_KEY, secret = process.env.TIKTOK_CLIENT_SECRET;
  if (!key || !secret) throw new Error("Missing TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET in Netlify environment variables");
  return { key, secret };
}

export async function ttTokenRequest(form) {
  const { key, secret } = ttKeys();
  const res = await fetch(`${T}/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: key, client_secret: secret, ...form }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || d.error || !d.access_token) throw new Error(`TikTok sign-in failed: ${d.error_description || d.error || JSON.stringify(d)}`);
  return {
    access_token: d.access_token,
    refresh_token: d.refresh_token,
    open_id: d.open_id,
    scope: d.scope,
    expires_at: Date.now() + (d.expires_in || 86400) * 1000,
    refresh_expires_at: Date.now() + (d.refresh_expires_in || 31536000) * 1000,
  };
}

let cached = null;
async function token() {
  if (cached && cached.expires_at - Date.now() > 5 * 60_000) return cached.access_token;
  let a = await loadAuth("tiktok");
  if (!a) throw new Error("TikTok is not connected yet. Open the dashboard, pick the TikTok icon and press Connect.");
  if (a.expires_at - Date.now() < 5 * 60_000) {
    try {
      const n = await ttTokenRequest({ grant_type: "refresh_token", refresh_token: a.refresh_token });
      a = { ...a, ...n, refresh_token: n.refresh_token || a.refresh_token };
      await saveAuth("tiktok", a);
    } catch (e) {
      throw new Error(e.message + " (If this keeps happening, reconnect TikTok from the dashboard.)");
    }
  }
  cached = a;
  return a.access_token;
}

function explain(status, d) {
  const e = d?.error || {};
  const code = e.code && e.code !== "ok" ? e.code : "";
  let hint = "";
  if (/scope/i.test(code + e.message)) hint = " (Missing permission. Reconnect TikTok and accept every permission.)";
  else if (/unaudited|not.?audited/i.test(code + e.message)) hint = " (Your TikTok app has not passed TikTok's audit yet, so it can only post as private: SELF_ONLY.)";
  else if (/rate/i.test(code)) hint = " (TikTok rate limit. Try again later.)";
  return `TikTok API error ${status}: ${code} ${e.message || JSON.stringify(d)}${hint}`;
}

export async function tt(path, { method = "GET", params, body } = {}) {
  const u = new URL(`${T}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== "") u.searchParams.set(k, String(v));
  const res = await fetch(u, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, ...(body ? { "Content-Type": "application/json; charset=UTF-8" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || (d.error?.code && d.error.code !== "ok")) throw new Error(explain(res.status, d));
  return d.data ?? d;
}

// ---------- reads ----------

export async function ttAccount() {
  try {
    return (await tt("user/info/", { params: { fields: "open_id,avatar_url,display_name,username,bio_description,profile_deep_link,follower_count,following_count,likes_count,video_count" } })).user;
  } catch (e) {
    if (!/scope/i.test(e.message)) throw e;
    return (await tt("user/info/", { params: { fields: "open_id,avatar_url,display_name" } })).user;
  }
}

export const ttVideos = ({ cursor, maxCount = 20 } = {}) =>
  tt("video/list/", {
    method: "POST",
    params: { fields: "id,title,video_description,cover_image_url,create_time,share_url,view_count,like_count,comment_count,share_count,duration" },
    body: { max_count: maxCount, ...(cursor ? { cursor } : {}) },
  });

export const ttCreatorInfo = () => tt("post/publish/creator_info/query/", { method: "POST" });

// ---------- publishing ----------

async function pollStatus(publishId, timeoutMs = 9 * 60_000) {
  const t0 = Date.now();
  for (;;) {
    const s = await tt("post/publish/status/fetch/", { method: "POST", body: { publish_id: publishId } });
    if (s.status === "PUBLISH_COMPLETE") return s;
    if (s.status === "SEND_TO_USER_INBOX") return s;
    if (s.status === "FAILED") throw new Error(`TikTok publishing failed: ${s.fail_reason || "unknown reason"}`);
    if (Date.now() - t0 > timeoutMs) throw new Error("TikTok is still processing after 9 minutes. Check post status later.");
    await sleep(5000);
  }
}

export async function ttPublish(p, state, save) {
  let publishId = state.publishId;
  const draft = p.mode === "draft";
  if (!publishId) {
    const postInfo = {
      title: (p.caption || "").slice(0, 2200),
      privacy_level: p.privacy || "SELF_ONLY",
      disable_comment: !!p.disableComment,
      disable_duet: !!p.disableDuet,
      disable_stitch: !!p.disableStitch,
      ...(p.coverTimestampMs != null ? { video_cover_timestamp_ms: p.coverTimestampMs } : {}),
      brand_content_toggle: !!p.brandedContent,
      brand_organic_toggle: !!p.brandedOrganic,
      is_aigc: !!p.aiGenerated,
    };
    if (!draft) {
      const info = await ttCreatorInfo();
      const allowed = info.privacy_level_options || [];
      if (allowed.length && !allowed.includes(postInfo.privacy_level))
        throw new Error(`Privacy ${postInfo.privacy_level} is not allowed for this account right now. Allowed: ${allowed.join(", ")}`);
    }
    const initPath = draft ? "post/publish/inbox/video/init/" : "post/publish/video/init/";
    let sourceInfo, bytes, type = "video/mp4";
    if (process.env.TIKTOK_PULL_FROM_URL === "true") {
      sourceInfo = { source: "PULL_FROM_URL", video_url: p.mediaUrl };
    } else {
      const v = await fetch(p.mediaUrl);
      if (!v.ok) throw new Error(`Could not download video (${v.status})`);
      type = (v.headers.get("content-type") || "video/mp4").split(";")[0];
      if (type.includes("text/html")) throw new Error("Link returns a web page, not a video file");
      bytes = new Uint8Array(await v.arrayBuffer());
      if (bytes.byteLength > MAX_BYTES) throw new Error("Video is over 250 MB");
      const MB = 1024 * 1024;
      const chunk = bytes.byteLength < 10 * MB ? bytes.byteLength : 10 * MB;
      sourceInfo = { source: "FILE_UPLOAD", video_size: bytes.byteLength, chunk_size: chunk, total_chunk_count: Math.max(1, Math.floor(bytes.byteLength / chunk)) };
    }
    const init = await tt(initPath, { method: "POST", body: { ...(draft ? {} : { post_info: postInfo }), source_info: sourceInfo } });
    publishId = init.publish_id;
    await save({ publishId });
    if (bytes) {
      const { chunk_size: cs, total_chunk_count: n } = sourceInfo;
      for (let i = 0; i < n; i++) {
        const start = i * cs, end = i === n - 1 ? bytes.byteLength - 1 : start + cs - 1;
        const part = bytes.subarray(start, end + 1);
        const r = await fetch(init.upload_url, {
          method: "PUT",
          headers: { "Content-Type": type, "Content-Length": String(part.byteLength), "Content-Range": `bytes ${start}-${end}/${bytes.byteLength}` },
          body: part,
        });
        if (!r.ok) throw new Error(`TikTok upload failed at chunk ${i + 1}/${n}: ${r.status} ${await r.text()}`);
      }
    }
  }
  const s = await pollStatus(publishId);
  const id = s.publicaly_available_post_id?.[0] || s.publicly_available_post_id?.[0];
  return {
    postId: id || publishId,
    url: null,
    note: s.status === "SEND_TO_USER_INBOX" ? "Sent to your TikTok inbox as a draft. Open TikTok to finish and post it." : undefined,
  };
}
