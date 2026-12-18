// Momentum: is a posted video going viral, rising, steady, slowing, or dead?
// Re-scored on every dashboard refresh from each video's recent history (views, likes,
// comments over the last 1h / 6h / 24h), its last view, and the channel's own normal pace.
// Works the same for YouTube, Instagram and TikTok.

const H = 3600_000;

// ---------- history (stored per platform as { [videoId]: [[t, views, likes, comments, spread, follows], ...] }) ----------
// spread = shares + saves + reposts (what each platform reports).
const spread = (v) => (v.shares || 0) + (v.saves || 0) + (v.reposts || 0);

// Add a point every 10 minutes; keep every point for 24h, then one per hour, up to 7 days.
// A video seen for the first time within 48h of posting gets a starting point of 0 at its post time,
// so new videos can be judged right away.
export function updateHistory(vhist, videos, t) {
  let changed = false;
  const keep = new Set();
  for (const v of videos) {
    keep.add(v.id);
    let arr = vhist[v.id];
    if (!arr) {
      arr = vhist[v.id] = [];
      const liveAt = new Date(v.liveAt).getTime();
      if (liveAt && t - liveAt < 48 * H && t - liveAt > 60_000) arr.push([liveAt, 0, 0, 0, 0, 0]);
    }
    const last = arr[arr.length - 1];
    if (!last || t - last[0] >= 10 * 60_000) {
      arr.push([t, v.views, v.likes, v.comments, spread(v), v.follows || 0]);
      changed = true;
    }
  }
  for (const id of Object.keys(vhist)) {
    if (!keep.has(id)) { delete vhist[id]; changed = true; continue; }
    if (!changed) continue;
    const out = [];
    for (const p of vhist[id]) {
      if (t - p[0] > 7 * 24 * H) continue;
      const prev = out[out.length - 1];
      if (prev && t - p[0] > 24 * H && p[0] - prev[0] < H) continue; // thin to hourly after 24h
      out.push(p);
    }
    vhist[id] = out;
  }
  return changed;
}

// ---------- scoring ----------

const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Views gained over the last `ms`, using the newest stored point at or before (now - ms).
// If history doesn't reach back that far, uses the oldest point and reports the shorter span.
function gained(points, now, ms) {
  const cur = points[points.length - 1];
  let base = null;
  for (const p of points) { if (p[0] <= now - ms) base = p; else break; }
  const full = !!base;
  base ||= points[0];
  const spanH = Math.max((cur[0] - base[0]) / H, 1 / 60);
  return { views: cur[1] - base[1], likes: cur[2] - base[2], comments: cur[3] - base[3], spread: (cur[4] || 0) - (base[4] || 0), follows: (cur[5] || 0) - (base[5] || 0), spanH, full };
}

const f = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString("en-US");
const x = (r) => (r >= 10 ? Math.round(r) : Math.round(r * 10) / 10) + "×";

// Channel's normal pace: median views/hour over each video's first 3 days.
export function channelPace(videos, now) {
  const rates = videos
    .filter((v) => v.liveAt && now - new Date(v.liveAt).getTime() > 2 * H)
    .map((v) => v.views / Math.min(Math.max((now - new Date(v.liveAt).getTime()) / H, 1), 72));
  return Math.max(median(rates), 1); // at least 1 view/hour, so tiny channels aren't judged on noise
}

export const LEVELS = {
  viral:   { label: "Viral",   emoji: "🔥", rank: 5 },
  rising:  { label: "Rising",  emoji: "🚀", rank: 4 },
  steady:  { label: "Steady",  emoji: "➖", rank: 3 },
  new:     { label: "Measuring", emoji: "⏳", rank: 2 },
  slowing: { label: "Slowing", emoji: "📉", rank: 1 },
  dead:    { label: "Dead",    emoji: "💀", rank: 0 },
};

// Returns { level, label, emoji, score (0-100), why, r1, r24 }.
export function momentum(v, hist, pace, now) {
  const points = [...(hist || [])];
  const last = points[points.length - 1];
  const sp = spread(v);
  const fo = v.follows || 0;
  if (!last || last[0] < now - 60_000 || last[1] !== v.views || (last[5] || 0) !== fo) points.push([now, v.views, v.likes, v.comments, sp, fo]);
  const ageH = Math.max((now - new Date(v.liveAt).getTime()) / H, 0);
  const histH = points.length > 1 ? (now - points[0][0]) / H : 0;
  const sinceView = v.lastViewedAt ? (now - v.lastViewedAt) / H : null;
  // Engagement: shares, saves and reposts count double, a follow it brought counts 5×.
  const er = v.views ? (v.likes + v.comments + 2 * sp + 5 * fo) / v.views : 0;
  const spreadRate = v.views ? sp / v.views : 0;

  const g1 = gained(points, now, H), g6 = gained(points, now, 6 * H), g24 = gained(points, now, 24 * H);
  const known = histH >= 0.75; // enough history to measure speed
  // Speed now (views/hour): last hour from history; for a young video without history, its lifetime average.
  const r1 = known ? g1.views / g1.spanH : ageH < 48 ? v.views / Math.max(ageH, 0.25) : 0;
  const r6 = histH >= 2 ? g6.views / g6.spanH : r1;
  const r24 = histH >= 2 ? g24.views / g24.spanH : r1;
  const ratio = r1 / pace; // vs your normal
  const trend = histH >= 2 ? (r6 > 0 ? r1 / r6 : r1 > 0 ? 3 : 1) : 1; // >1 speeding up, <1 slowing down

  const out = (level, why) => {
    // Recent likes and follows push the score: likes per 100 recent views, and followers brought in 24h.
    const likeRate6 = g6.views > 0 ? (g6.likes + g6.comments) / g6.views : 0;
    let score = 50 + 18 * Math.log2(Math.max(ratio, 0.05)) + 8 * Math.log2(Math.min(Math.max(trend, 0.25), 4)) + Math.min(er * 100, 15)
      + Math.min(likeRate6 * 60, 8) + Math.min(g24.follows * 4, 12);
    const [lo, hi] = { viral: [85, 100], rising: [60, 90], steady: [35, 65], new: [40, 60], slowing: [12, 40], dead: [0, 8] }[level];
    score = Math.round(Math.min(Math.max(score, lo), hi));
    if ((level === "viral" || level === "rising") && sp > 0 && !why.includes("shares/saves")) why += ` · ${f(sp)} share${sp === 1 ? "" : "s"}/saves`;
    if (level !== "dead" && g24.follows >= 1 && !why.includes("follower")) why += ` · brought ${f(g24.follows)} follower${g24.follows >= 2 ? "s" : ""}`;
    return { level, ...LEVELS[level], score, why, r1: Math.round(r1 * 10) / 10, r24: Math.round(r24 * 10) / 10 };
  };
  const pct = (er * 100).toFixed(1) + "%";

  // 1. Viral: far above your normal pace, with real volume.
  if (ratio >= 5 && r1 >= 20 && (known || ageH >= 0.5)) return out("viral", `${f(r1)} views/hour · ${x(ratio)} your normal pace`);
  if (histH >= 6 && g6.views >= 150 && g6.views / g6.spanH >= 5 * pace) return out("viral", `+${f(g6.views)} views in ${Math.round(g6.spanH)}h · ${x(g6.views / g6.spanH / pace)} normal`);

  // 2. Dead: a day old and (almost) nothing new for 24 hours.
  if (ageH >= 24) {
    const quiet24 = histH >= 20 && g24.views <= Math.max(1, v.views * 0.01);
    const noViewDay = sinceView != null && sinceView >= 24;
    const neverSeen = sinceView == null && histH >= 20 && g24.views === 0;
    if (quiet24 || noViewDay || neverSeen)
      return out("dead", sinceView != null ? `no new views for ${f(sinceView)}h` : `${g24.views} new views in 24h`);
  }

  // 3. Too early to judge.
  if (!known && ageH < 0.75) return out("new", "just posted · measuring");

  // 4. Rising: above normal and speeding up, or strong engagement while still getting views.
  if ((ratio >= 1.5 && trend >= 1.1 && r1 >= 2) || (ratio >= 2.5 && r1 >= 3))
    return out("rising", `${f(r1)} views/hour · ${x(ratio)} normal${trend > 1.2 ? " · speeding up" : ""}`);
  // Followers: a video that keeps turning viewers into followers is worth pushing.
  if (histH >= 1 && g6.follows >= 10 && r1 > 0) return out("viral", `brought ${f(g6.follows)} followers in ${Math.max(1, Math.round(g6.spanH))}h · ${f(r1)} views/hour`);
  if (histH >= 1 && g24.follows >= 2 && r1 > 0 && ratio >= 0.5) return out("rising", `brought ${f(g24.follows)} followers in ${g24.full ? "24h" : Math.max(1, Math.round(g24.spanH)) + "h"} · still getting views`);
  // Likes: a strong like rate on recent views means people love it.
  if (histH >= 1 && g6.views >= 15 && (g6.likes + g6.comments) / g6.views >= 0.1 && r1 > 0 && ratio >= 0.8)
    return out("rising", `${Math.round((g6.likes + g6.comments) / g6.views * 100)}% of recent viewers liked or commented · still getting views`);
  const g6s = histH >= 1 ? g6.spread : 0;
  if (g6s >= 3 && spreadRate >= 0.02 && r1 > 0)
    return out("rising", `being shared · +${g6s} shares/saves in ${Math.max(1, Math.round(g6.spanH))}h · ${(spreadRate * 100).toFixed(1)}% of viewers`);
  if (er >= 0.08 && v.views >= 20 && r1 > 0 && ratio >= 0.8)
    return out("rising", `${pct} engagement (likes, comments, shares, saves) · still getting views`);

  // 5. Slowing: clearly losing speed after the first hours.
  const lastDay = `${f(g24.views)} views in the last ${g24.full ? "24h" : Math.max(1, Math.round(g24.spanH)) + "h"}`;
  if (histH >= 3 && ageH >= 3 && trend < 0.5) return out("slowing", `${f(r1)} views/hour, down from ${f(r6)} · ${lastDay}`);
  if (known && ageH >= 6 && ratio < 0.25 && r24 < pace / 2) return out("slowing", `${lastDay} · below your normal pace`);

  if (!known) return out("new", sinceView != null ? `last view ${f(sinceView)}h ago · collecting history` : "collecting history");
  return out("steady", `${f(r1)} views/hour · about your normal pace`);
}

// Score every posted video of one platform.
export function scoreAll(videos, vhist, now) {
  const posted = videos.filter((v) => v.status === "posted");
  const pace = channelPace(posted, now);
  const out = {};
  for (const v of posted) out[v.id] = momentum(v, vhist[v.id], pace, now);
  return { pace, byId: out };
}
