// Shared data layer for the ODDLINE live dashboard.
// Every pull is compared with the previous one to produce live events
// (new views, likes, comments, subscribers, videos going live).
import { updateHistory, scoreAll } from "./momentum.mjs";
import { getStore } from "@netlify/blobs";

const YT = "https://www.googleapis.com/youtube/v3";
const KEEP_SNAPSHOTS_MS = 30 * 24 * 3600 * 1000; // 30 days of history for the chart
const MAX_EVENTS = 30; // Activity shows 7, expandable to 30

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

const n = (x) => Number(x || 0);

// Shares and saves (adds to playlists) per video. Only YouTube Analytics has these, and it
// updates about once a day, so ask at most every 3 hours. Never breaks the dashboard.
async function ytEngagement() {
  const s = store("youtube");
  const c = await s.get("ytEng", { type: "json" }).catch(() => null);
  if (c && Date.now() - c.t < 3 * 3600_000) return c.d;
  try {
    const u = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
    const p = { ids: "channel==MINE", startDate: "2005-01-01", endDate: new Date().toISOString().slice(0, 10), metrics: "shares,videosAddedToPlaylists,subscribersGained", dimensions: "video", sort: "-shares", maxResults: "200" };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${await accessToken()}` } });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message || String(r.status));
    const d = {};
    for (const [id, sh, sv, sg] of j.rows || []) d[id] = { shares: n(sh), saves: n(sv), follows: n(sg) };
    await s.setJSON("ytEng", { t: Date.now(), d });
    return d;
  } catch (e) {
    console.warn("YouTube shares/saves unavailable:", e.message);
    await s.setJSON("ytEng", { t: Date.now() - 2 * 3600_000, d: c?.d || {} }).catch(() => {}); // retry in 1h
    return c?.d || {};
  }
}

// Live pull from YouTube: channel, latest 50 uploads, latest 25 comments (4 quota units).
export async function collect() {
  const ch = (await api("channels", { part: "snippet,statistics,contentDetails", mine: true })).items?.[0];
  if (!ch) throw new Error("No channel found");
  const pl = await api("playlistItems", {
    part: "contentDetails",
    playlistId: ch.contentDetails.relatedPlaylists.uploads,
    maxResults: 50,
  });
  const ids = (pl.items || []).map((i) => i.contentDetails.videoId);
  const vids = ids.length
    ? (await api("videos", { part: "snippet,status,statistics,contentDetails", id: ids.join(",") })).items || []
    : [];
  let comments = [];
  try {
    const ct = await api("commentThreads", {
      part: "snippet",
      allThreadsRelatedToChannelId: ch.id,
      maxResults: 25,
      order: "time",
      textFormat: "plainText",
    });
    comments = (ct.items || []).map((t) => {
      const c = t.snippet.topLevelComment.snippet;
      return {
        id: t.id,
        videoId: t.snippet.videoId,
        author: c.authorDisplayName,
        authorChannelId: c.authorChannelId?.value || null,
        avatar: c.authorProfileImageUrl,
        text: c.textDisplay,
        likes: n(c.likeCount),
        replies: n(t.snippet.totalReplyCount),
        at: c.publishedAt,
      };
    });
  } catch {
    // Comments are a bonus: never fail the whole dashboard because of them.
  }
  const eng = await ytEngagement();
  return {
    t: Date.now(),
    channel: {
      id: ch.id,
      title: ch.snippet.title,
      handle: ch.snippet.customUrl,
      avatar: ch.snippet.thumbnails?.default?.url,
      subscribers: n(ch.statistics.subscriberCount),
      views: n(ch.statistics.viewCount),
      videoCount: n(ch.statistics.videoCount),
    },
    videos: vids.map((v) => ({
      id: v.id,
      title: v.snippet.title,
      thumbnail: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url,
      uploadedAt: v.snippet.publishedAt,
      url: `https://youtube.com/shorts/${v.id}`,
      privacy: v.status.privacyStatus,
      publishAt: v.status.publishAt || null,
      views: n(v.statistics?.viewCount),
      likes: n(v.statistics?.likeCount),
      comments: n(v.statistics?.commentCount),
      shares: n(eng[v.id]?.shares),
      saves: n(eng[v.id]?.saves),
      followsReported: n(eng[v.id]?.follows), // subscribers gained from this video (YouTube Analytics)
    })),
    comments,
  };
}

// Strong consistency: always read the very latest write, so a pull is never compared
// with an old copy (which would report the same views twice).
const storeName = (platform) => (platform === "youtube" ? "oddline-dashboard" : `oddline-dashboard-${platform}`);
const store = (platform = "youtube") => getStore({ name: storeName(platform), consistency: "strong" });
const get = async (platform, k, d) => (await store(platform).get(k, { type: "json" })) ?? d;

const statusOf = (v) =>
  v.publishAt && v.privacy === "private" ? "scheduled" : v.privacy === "public" ? "posted" : v.privacy;

// Compare a new pull with the previous one and record what happened.
function diff(prev, cur) {
  if (!prev) return [];
  const out = [];
  const t = cur.t;
  const title = Object.fromEntries(cur.videos.map((v) => [v.id, v.title]));
  const before = Object.fromEntries(prev.videos.map((v) => [v.id, v]));
  const subs = cur.channel.subscribers - prev.channel.subscribers;
  if (subs > 0) out.push({ type: "sub", count: subs, total: cur.channel.subscribers });
  if (subs < 0) out.push({ type: "unsub", count: -subs, total: cur.channel.subscribers });
  // Only audience activity: uploads, edits and privacy changes made by the owner are not logged.
  for (const v of cur.videos) {
    const b = before[v.id];
    if (!b || statusOf(v) !== "posted") continue; // hidden/scheduled videos don't count
    for (const [k, type] of [["views", "view"], ["likes", "like"], ["shares", "share"], ["saves", "save"], ["reposts", "repost"]]) {
      const d = n(v[k]) - n(b[k]);
      if (d > 0) out.push({ type, count: d, videoId: v.id, title: v.title, total: v[k] });
    }
  }
  const seen = new Set((prev.comments || []).map((c) => c.id));
  for (const c of cur.comments || []) {
    if (c.authorChannelId && c.authorChannelId === cur.channel.id) continue; // your own comments
    if (!seen.has(c.id) && new Date(c.at).getTime() > prev.t - 3600_000)
      out.push({ type: "comment", videoId: c.videoId, title: title[c.videoId] || "", author: c.author, avatar: c.avatar, text: c.text, at: c.at });
  }
  return out.map((e, i) => ({ id: `${t}-${i}`, t, ...e }));
}

// YouTube serves counts from several servers, so a number can flip 1 → 0 → 1 between pulls.
// Keep the highest value seen; accept a lower one only if it stays lower for 30 minutes
// (real drops: spam views removed, a like taken back). Stops fake "+1" events.
const SETTLE_MS = 30 * 60 * 1000;
const COUNTERS = ["views", "likes", "comments", "shares", "saves", "reposts"];
function settleValue(p, value, t) {
  if (!p || value >= p.max) return { max: value, lowSince: null };
  if (!p.lowSince) return { max: p.max, lowSince: t };
  if (t - p.lowSince >= SETTLE_MS) return { max: value, lowSince: null };
  return p;
}
function settle(cur, peaks) {
  const next = {};
  const videos = cur.videos.map((v) => {
    const p = peaks[v.id] || {};
    const q = {};
    for (const k of COUNTERS) q[k] = settleValue(p[k], n(v[k]), cur.t);
    next[v.id] = q;
    return { ...v, ...Object.fromEntries(COUNTERS.map((k) => [k, q[k].max])) };
  });
  const sp = settleValue(peaks._subs, cur.channel.subscribers, cur.t);
  next._subs = sp;
  return { settled: { ...cur, channel: { ...cur.channel, subscribers: sp.max }, videos }, peaks: next };
}

// Store a new pull: snapshot history, event log, last-viewed times.
export async function record(raw, platform = "youtube") {
  const s = store(platform);
  const get = (k, d) => (s.get(k, { type: "json" }).then((v) => v ?? d));
  const { settled: cur, peaks } = settle(raw, await get("peaks", {}));
  const prevMeta = await s.getWithMetadata("latest", { type: "json" });
  const prev = prevMeta?.data ?? null;
  // Claim this pull: if another request saved a newer pull meanwhile, don't log its changes twice.
  const claim = await s.setJSON("latest", cur, prevMeta?.etag ? { onlyIfMatch: prevMeta.etag } : { onlyIfNew: true });
  if (claim && claim.modified === false) return loadState(platform);
  const events = diff(prev, cur);

  const lastViewed = await get("lastViewed", {});
  for (const e of events) if (e.type === "view") lastViewed[e.videoId] = e.t;

  // Which video brought new followers? Platforms (except YouTube Analytics) don't say, so credit them
  // to the videos that got views in the same pull, split by their share of those views.
  // If nothing got views, credit the video viewed most recently in the last hour.
  const vfollows = await get("vfollows", {});
  const subEv = events.find((e) => e.type === "sub");
  if (subEv) {
    const viewEv = events.filter((e) => e.type === "view");
    let credit = viewEv.map((e) => [e.videoId, e.count]);
    if (!credit.length) {
      const [id, t] = Object.entries(lastViewed).sort((a, b) => b[1] - a[1])[0] || [];
      if (id && cur.t - t < 3600_000) credit = [[id, 1]];
    }
    const total = credit.reduce((a, [, c]) => a + c, 0);
    for (const [id, c] of credit) vfollows[id] = Math.round(((vfollows[id] || 0) + (subEv.count * c) / total) * 100) / 100;
    const top = credit.sort((a, b) => b[1] - a[1])[0];
    if (top) { const v = cur.videos.find((x) => x.id === top[0]); if (v) { subEv.videoId = v.id; subEv.title = v.title; } }
  }
  // Followers per video: YouTube's own number when it has one, else our estimate.
  for (const v of cur.videos) v.follows = Math.max(n(v.followsReported), Math.round(vfollows[v.id] || 0));

  const log = (await get("events", [])).concat(events).slice(-MAX_EVENTS);
  const snaps = (await get("snapshots", [])).filter((s) => s.t > Date.now() - KEEP_SNAPSHOTS_MS);
  const lastSnap = snaps[snaps.length - 1];
  // History: at most one point every 10 minutes keeps the file small.
  if (!lastSnap || !lastSnap.p || cur.t - lastSnap.t >= 10 * 60 * 1000) {
    const posted = cur.videos.filter((v) => statusOf(v) === "posted");
    snaps.push({
      t: cur.t,
      p: 1, // posted-only totals
      subs: cur.channel.subscribers,
      views: posted.reduce((a, v) => a + v.views, 0),
      likes: posted.reduce((a, v) => a + v.likes, 0),
    });
  }

  // Per-video history for the momentum score (only written when a 10-minute point is added).
  const vhist = await get("vhist", {});
  const postedNow = cur.videos.filter((v) => statusOf(v) === "posted").map((v) => ({ ...v, liveAt: v.publishAt || v.uploadedAt }));
  const vhChanged = updateHistory(vhist, postedNow, cur.t);

  await Promise.all([
    s.setJSON("peaks", peaks),
    s.setJSON("events", log),
    s.setJSON("lastViewed", lastViewed),
    s.setJSON("snapshots", snaps),
    vhChanged ? s.setJSON("vhist", vhist) : null,
    subEv ? s.setJSON("vfollows", vfollows) : null,
  ]);
  return { latest: cur, events: log, lastViewed, snapshots: snaps, vhist, vfollows };
}

export async function clearEvents(platform = "youtube") {
  await store(platform).setJSON("events", []);
}

export async function loadState(platform = "youtube") {
  const [latest, events, lastViewed, snapshots, vhist, vfollows] = await Promise.all([
    get(platform, "latest", null),
    get(platform, "events", []),
    get(platform, "lastViewed", {}),
    get(platform, "snapshots", []),
    get(platform, "vhist", {}),
    get(platform, "vfollows", {}),
  ]);
  return { latest, events, lastViewed, snapshots, vhist, vfollows };
}

export function buildDashboard({ latest, events, lastViewed, snapshots, vhist = {}, vfollows = {} }) {
  const live = latest;
  const titles = Object.fromEntries(live.videos.map((v) => [v.id, v.title]));
  const urls = Object.fromEntries(live.videos.map((v) => [v.id, v.url]));
  const videos = live.videos.map((v) => ({
    ...v,
    status: statusOf(v),
    // When it went (or goes) public: scheduled time, else upload time.
    liveAt: v.publishAt || v.uploadedAt,
    lastViewedAt: lastViewed[v.id] || null,
    follows: Math.max(n(v.followsReported), Math.round(vfollows[v.id] || 0)),
  }));
  // Momentum: re-scored on every refresh (views, likes, comments, last view, vs. the channel's normal pace).
  const mo = scoreAll(videos, vhist, Date.now());
  for (const v of videos) if (mo.byId[v.id]) v.momentum = mo.byId[v.id];
  const posted = videos.filter((v) => v.status === "posted");
  const sum = (k) => posted.reduce((a, v) => a + n(v[k]), 0);
  const DAY = 86400000;
  const in90 = posted.filter((v) => live.t - new Date(v.liveAt).getTime() <= 90 * DAY);
  // Old-format points (with a per-video "v" map) used YouTube's lagging channel counter, so skip them.
  const series = snapshots.filter((s) => s.p).map((s) => ({ t: s.t, views: s.views, subs: s.subs }));
  const viewsNow = sum("views");
  if (!series.length || series[series.length - 1].t < live.t) series.push({ t: live.t, views: viewsNow, subs: live.channel.subscribers });

  return {
    updatedAt: new Date(live.t).toISOString(),
    trackingSince: new Date((snapshots.find((s) => s.p) || live).t).toISOString(),
    channel: { ...live.channel, views: Math.max(live.channel.views, viewsNow), videoCount: Math.max(live.channel.videoCount, videos.length) },
    totals: { subscribers: live.channel.subscribers, views: viewsNow, likes: sum("likes"), comments: sum("comments"), shares: sum("shares"), saves: sum("saves"), reposts: sum("reposts") },
    // Inputs for the YouTube Partner Program goals (public Shorts only, last 90 days).
    goals: {
      subscribers: live.channel.subscribers,
      publicUploads90: in90.length,
      shortsViews90: in90.reduce((a, v) => a + v.views, 0),
    },
    counts: {
      scheduled: videos.filter((v) => v.status === "scheduled").length,
      posted: videos.filter((v) => v.status === "posted").length,
      hidden: videos.filter((v) => v.status === "unlisted" || v.status === "private").length,
    },
    videos,
    comments: (live.comments || [])
      .filter((c) => !c.authorChannelId || c.authorChannelId !== live.channel.id) // hide your own comments
      .map((c) => ({ ...c, videoTitle: titles[c.videoId] || "", videoUrl: urls[c.videoId] || c.videoUrl || null })),
    // Each Activity item carries its video's current momentum, so it can be coloured.
    events: events.slice(-MAX_EVENTS).reverse().map((e) => (e.videoId && mo.byId[e.videoId] ? { ...e, mo: mo.byId[e.videoId].level } : e)),
    momentumPace: Math.round(mo.pace * 10) / 10,
    series,
  };
}
