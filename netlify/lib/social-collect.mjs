// Live pulls for Instagram and TikTok, shaped like the YouTube pull so the same
// snapshot / event / chart code works for all three. (Followers are stored as `subscribers`.)
import { getStore } from "@netlify/blobs";
import { ig, igAccount } from "./instagram.mjs";
import { ttAccount, ttVideos } from "./tiktok.mjs";

const n = (x) => Number(x || 0);
const firstLine = (s, d) => String(s || "").split("\n")[0].trim().slice(0, 90) || d;

// Instagram only reports views one post at a time, so cache them: the newest posts refresh
// often, older ones rarely, and at most 8 insight calls run per pull (keeps rate limits happy).
let igNoEngFields = 0;
const viewStore = () => getStore({ name: "oddline-dashboard-instagram", consistency: "strong" });

export async function collectInstagram() {
  const me = await igAccount();
  // Shares, saves and reposts are plain post fields (since June 2026). If this account's API version
  // doesn't know them yet, fall back to the old field list so the dashboard keeps working.
  const base = "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,comments.limit(5){id,text,username,timestamp,like_count}";
  let page;
  if (!igNoEngFields) {
    try { page = await ig("me/media", { params: { fields: base + ",shares_count,saved_count,reposts_count", limit: 25 } }); }
    catch (e) { console.warn("Instagram shares/saves/reposts unavailable:", e.message); igNoEngFields = Date.now(); }
  } else if (Date.now() - igNoEngFields > 6 * 3600_000) igNoEngFields = 0; // try again later
  page ||= await ig("me/media", { params: { fields: base, limit: 25 } });
  const media = page.data || [];
  const cache = (await viewStore().get("igViews", { type: "json" })) ?? {};
  const now = Date.now();
  const due = media
    .map((m, i) => ({ id: m.id, age: now - (cache[m.id]?.t || 0), ttl: i < 5 ? 2 * 60_000 : 30 * 60_000 }))
    .filter((x) => x.age >= x.ttl)
    .sort((a, b) => b.age - a.age)
    .slice(0, 8);
  const results = await Promise.allSettled(
    due.map(async ({ id }) => {
      const d = await ig(`${id}/insights`, { params: { metric: "views" } });
      const m = d.data?.[0];
      cache[id] = { v: n(m?.values?.[0]?.value ?? m?.total_value?.value), t: now };
    }),
  );
  await viewStore().setJSON("igViews", cache);
  // Don't hide failures: if no views call worked, report why (usually the insights
  // permission is missing) so the dashboard says so instead of showing 0 views.
  const failed = results.filter((r) => r.status === "rejected");
  const viewsError = due.length && failed.length === results.length ? failed[0].reason?.message || String(failed[0].reason) : null;
  if (viewsError) console.warn("Instagram views unavailable:", viewsError);

  const comments = media
    .flatMap((m) =>
      (m.comments?.data || []).map((c) => ({
        id: c.id,
        videoId: m.id,
        videoUrl: m.permalink,
        author: "@" + c.username,
        authorChannelId: c.username === me.username ? String(me.user_id || me.id) : null,
        avatar: null,
        text: c.text,
        likes: n(c.like_count),
        replies: 0,
        at: c.timestamp,
      })),
    )
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 25);

  return {
    t: now,
    viewsError,
    channel: {
      id: String(me.user_id || me.id),
      title: me.name || me.username,
      handle: "@" + me.username,
      avatar: me.profile_picture_url,
      subscribers: n(me.followers_count),
      following: n(me.follows_count),
      views: 0,
      videoCount: n(me.media_count),
    },
    videos: media.map((m) => ({
      id: m.id,
      title: firstLine(m.caption, m.media_product_type === "REELS" ? "Reel" : "Post"),
      thumbnail: m.thumbnail_url || m.media_url || null,
      uploadedAt: m.timestamp,
      url: m.permalink,
      privacy: "public",
      publishAt: null,
      views: n(cache[m.id]?.v),
      likes: n(m.like_count),
      comments: n(m.comments_count),
      shares: n(m.shares_count),
      saves: n(m.saved_count),
      reposts: n(m.reposts_count),
    })),
    comments,
  };
}

export async function collectTikTok() {
  const u = await ttAccount();
  let list = { videos: [] };
  try {
    list = await ttVideos({ maxCount: 20 });
  } catch (e) {
    if (!/scope/i.test(e.message)) throw e; // video.list not granted: show the account only
  }
  return {
    t: Date.now(),
    channel: {
      id: u.open_id,
      title: u.display_name,
      handle: u.username ? "@" + u.username : u.display_name,
      avatar: u.avatar_url,
      subscribers: n(u.follower_count),
      following: n(u.following_count),
      views: 0,
      videoCount: n(u.video_count),
    },
    videos: (list.videos || []).map((v) => ({
      id: v.id,
      title: firstLine(v.title || v.video_description, "TikTok video"),
      thumbnail: v.cover_image_url || null,
      uploadedAt: new Date(n(v.create_time) * 1000).toISOString(),
      url: v.share_url,
      privacy: "public",
      publishAt: null,
      views: n(v.view_count),
      likes: n(v.like_count),
      comments: n(v.comment_count),
      shares: n(v.share_count), // TikTok's public API has shares only (no saves or reposts)
    })),
    comments: [], // TikTok's public API has no comment endpoint
  };
}
