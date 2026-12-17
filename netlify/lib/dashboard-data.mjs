// Shared data collection for the ODDLINE dashboard (used by /api/dashboard and the hourly snapshot job).
import { getStore } from "@netlify/blobs";

const YT = "https://www.googleapis.com/youtube/v3";
const KEEP_MS = 8 * 24 * 3600 * 1000; // keep 8 days of snapshots
const WINDOW_MS = 48 * 3600 * 1000;

let cachedToken = null;
async function accessToken() {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: process.env.YT_CLIENT_ID,
      client_secret: process.env.YT_CLIENT_SECRET,
      refresh_token: process.env.YT_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error_description || data.error}`);
  cachedToken = { value: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

async function api(path, params) {
  const u = new URL(`${YT}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v));
  const res = await fetch(u, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(`YouTube API ${res.status}: ${data?.error?.message || JSON.stringify(data)}`);
  return data;
}

// Live pull from YouTube: channel + latest 50 uploads (3 quota units).
export async function collect() {
  const ch = (await api("channels", { part: "snippet,statistics,contentDetails", mine: true })).items?.[0];
  if (!ch) throw new Error("No channel found");
  const uploads = ch.contentDetails.relatedPlaylists.uploads;
  const pl = await api("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: 50 });
  const ids = (pl.items || []).map((i) => i.contentDetails.videoId);
  const vids = ids.length
    ? (await api("videos", { part: "snippet,status,statistics,contentDetails", id: ids.join(",") })).items || []
    : [];
  const n = (x) => Number(x || 0);
  return {
    t: Date.now(),
    channel: {
      id: ch.id,
      title: ch.snippet.title,
      handle: ch.snippet.customUrl,
      thumbnail: ch.snippet.thumbnails?.default?.url,
      subscribers: n(ch.statistics.subscriberCount),
      views: n(ch.statistics.viewCount),
      videoCount: n(ch.statistics.videoCount),
    },
    videos: vids.map((v) => ({
      id: v.id,
      title: v.snippet.title,
      thumbnail: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url,
      publishedAt: v.snippet.publishedAt,
      privacy: v.status.privacyStatus,
      publishAt: v.status.publishAt || null,
      duration: v.contentDetails?.duration,
      views: n(v.statistics?.viewCount),
      likes: n(v.statistics?.likeCount),
      comments: n(v.statistics?.commentCount),
    })),
  };
}

const store = () => getStore("oddline-dashboard");

export async function loadSnapshots() {
  return (await store().get("snapshots", { type: "json" })) || [];
}

// Compact form kept in history: channel totals + per-video counters.
function compact(s) {
  return {
    t: s.t,
    subs: s.channel.subscribers,
    views: s.videos.reduce((a, x) => a + x.views, 0), // sum of video views: channel counter lags

    v: Object.fromEntries(s.videos.map((x) => [x.id, [x.views, x.likes, x.comments]])),
  };
}

export async function saveSnapshot(s) {
  const all = (await loadSnapshots()).filter((x) => x.t > Date.now() - KEEP_MS);
  all.push(compact(s));
  await store().setJSON("snapshots", all);
  await store().setJSON("latest", s);
  return all;
}

// Pick the oldest snapshot inside the last 48 h as the baseline.
export function buildDashboard(live, history) {
  const now = live.t;
  const inWindow = history.filter((h) => h.t >= now - WINDOW_MS - 30 * 60 * 1000);
  const base = inWindow[0] || null;
  const coverageHours = base ? Math.round(((now - base.t) / 3600000) * 10) / 10 : 0;

  const videos = live.videos.map((v) => {
    const b = base?.v?.[v.id];
    // Everything a video earned since it was published inside the window is new.
    const isNew = v.publishedAt && new Date(v.publishedAt).getTime() >= now - WINDOW_MS;
    const d = isNew ? [v.views, v.likes, v.comments] : b ? [v.views - b[0], v.likes - b[1], v.comments - b[2]] : null;
    const status =
      v.publishAt && v.privacy === "private" ? "scheduled" : v.privacy === "public" ? "posted" : v.privacy;
    return { ...v, status, delta48h: d && { views: d[0], likes: d[1], comments: d[2] } };
  });

  const sum = (k) => videos.reduce((a, v) => a + (v.delta48h?.[k] || 0), 0);
  // Channel-level view history for the sparkline (one point per snapshot).
  const liveViews = live.videos.reduce((a, x) => a + x.views, 0);
  const series = inWindow
    .filter((h) => now - h.t > 5 * 60 * 1000)
    .map((h) => ({ t: h.t, subs: h.subs, views: h.v ? Object.values(h.v).reduce((a, x) => a + x[0], 0) : h.views }));
  series.push({ t: now, subs: live.channel.subscribers, views: liveViews });

  return {
    updatedAt: new Date(now).toISOString(),
    // YouTube's channel-wide counters update slowly, so totals come from the videos themselves.
    channel: {
      ...live.channel,
      views: Math.max(live.channel.views, liveViews),
      videoCount: Math.max(live.channel.videoCount, live.videos.length),
    },
    window: { hours: 48, coverageHours, baselineAt: base ? new Date(base.t).toISOString() : null },
    totals48h: {
      subscribers: base ? live.channel.subscribers - base.subs : null,
      views: sum("views"),
      likes: sum("likes"),
      comments: sum("comments"),
    },
    counts: {
      scheduled: videos.filter((v) => v.status === "scheduled").length,
      posted: videos.filter((v) => v.status === "posted").length,
      unlisted: videos.filter((v) => v.status === "unlisted").length,
      private: videos.filter((v) => v.status === "private").length,
    },
    series,
    videos,
  };
}
