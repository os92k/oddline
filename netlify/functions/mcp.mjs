import { timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { registerSocialTools, crossPost, crossPostFields } from "../lib/social-tools.mjs";

export const config = { path: "/mcp/:secret" };
const MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const YT = "https://www.googleapis.com/youtube/v3";
const YT_ANALYTICS = "https://youtubeanalytics.googleapis.com/v2/reports";

const details = {
  title: z.string().min(1).max(100),
  description: z.string().max(5000).default(""),
  tags: z.array(z.string()).default([]),
  privacy: z.enum(["private", "unlisted", "public"]).default("private"),
  madeForKids: z.boolean(),
  aiGenerated: z.boolean().describe("Realistic altered or AI-generated content"),
  publishAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "Schedule: ISO 8601 time to go public, e.g. 2026-12-20T18:00:00+03:00. " +
        "The video is uploaded as private and YouTube publishes it at that time.",
    ),
  categoryId: z.string().default("22").describe("YouTube category id. 22 = People & Blogs, 24 = Entertainment, 27 = Education"),
};

// A scheduled video must be private until its publish time.
function statusFor({ privacy, madeForKids, aiGenerated, publishAt }) {
  if (publishAt && new Date(publishAt) <= new Date()) throw new Error("publishAt must be in the future");
  return {
    privacyStatus: publishAt ? "private" : privacy,
    ...(publishAt ? { publishAt: new Date(publishAt).toISOString() } : {}),
    ...(madeForKids !== undefined ? { selfDeclaredMadeForKids: madeForKids } : {}),
    ...(aiGenerated !== undefined ? { containsSyntheticMedia: aiGenerated } : {}),
  };
}

// ---------- auth + API helpers ----------

let cachedToken = null;
async function accessToken() {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  for (const k of ["YT_CLIENT_ID", "YT_CLIENT_SECRET", "YT_REFRESH_TOKEN"]) {
    if (!process.env[k]) throw new Error(`Missing environment variable ${k} in Netlify`);
  }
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
  if (!res.ok) {
    const hint =
      data.error === "invalid_grant"
        ? " (Refresh token expired or revoked. If the OAuth consent screen is still in Testing, tokens die after 7 days: publish the app, re-run get-token.mjs and update YT_REFRESH_TOKEN.)"
        : "";
    throw new Error(`Google sign-in failed: ${data.error_description || data.error}${hint}`);
  }
  cachedToken = { value: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

function explain(status, body) {
  const msg = body?.error?.message || body?.error_description || JSON.stringify(body);
  const reason = body?.error?.errors?.[0]?.reason || "";
  let hint = "";
  if (status === 403 && /insufficient|scope/i.test(msg + reason)) {
    hint = " (The saved token is missing a permission. Re-run get-token.mjs and update YT_REFRESH_TOKEN.)";
  } else if (status === 403 && /accessNotConfigured|has not been used|disabled/i.test(msg + reason)) {
    hint = " (Enable this API in your Google Cloud project: YouTube Data API v3 / YouTube Analytics API.)";
  } else if (status === 403 && /quota/i.test(msg + reason)) {
    hint = " (YouTube API daily quota reached. It resets at midnight Pacific time.)";
  }
  return `YouTube API error ${status}: ${msg}${hint}`;
}

async function api(url, { method = "GET", params, body } = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  }
  const res = await fetch(u, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text } };
  }
  if (!res.ok) throw new Error(explain(res.status, data));
  return data;
}

const json = (v) => JSON.stringify(v, null, 2);

// ---------- uploads ----------

async function createSession(info, type, size) {
  const { title, description, tags, categoryId } = info;
  const res = await fetch(UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      "Content-Type": "application/json",
      "X-Upload-Content-Type": type,
      "X-Upload-Content-Length": String(size),
    },
    body: JSON.stringify({
      snippet: { title, description, tags, categoryId: categoryId || "22" },
      status: statusFor(info),
    }),
  });
  if (!res.ok) throw new Error(`YouTube rejected the upload: ${await res.text()}`);
  return res.headers.get("location");
}

async function uploadFromLink(args) {
  if (!args.videoUrl.startsWith("https://")) throw new Error("videoUrl must use https");
  statusFor(args); // fail fast on a bad schedule before downloading
  const video = await fetch(args.videoUrl);
  if (!video.ok) throw new Error(`Could not download video (${video.status})`);
  const type = video.headers.get("content-type") || "video/mp4";
  if (type.includes("text/html")) throw new Error("Link returns a web page, not a video file");
  if (Number(video.headers.get("content-length")) > MAX_BYTES) throw new Error("Video is over 100 MB");
  const bytes = await video.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Error("Video is over 100 MB");

  const session = await createSession(args, type, bytes.byteLength);
  const done = await fetch(session, { method: "PUT", headers: { "Content-Type": type }, body: bytes });
  const result = await done.json();
  if (!done.ok) throw new Error(`Upload failed: ${JSON.stringify(result)}`);
  const when = args.publishAt ? `private, scheduled to go public at ${args.publishAt}` : args.privacy;
  return (
    `Uploaded (${when}): https://youtube.com/shorts/${result.id} (video id: ${result.id})` +
    (result.status?.privacyStatus && result.status.privacyStatus !== (args.publishAt ? "private" : args.privacy)
      ? `\nNote: YouTube set privacy to ${result.status.privacyStatus}. Uploads from an unaudited API project are locked to private.`
      : "")
  );
}

// ---------- channel + videos ----------

async function channelInfo() {
  const data = await api(`${YT}/channels`, {
    params: { part: "snippet,statistics,contentDetails,status,brandingSettings", mine: true },
  });
  const c = data.items?.[0];
  if (!c) throw new Error("No channel found for this Google account");
  return json({
    channelId: c.id,
    title: c.snippet.title,
    customUrl: c.snippet.customUrl,
    description: c.snippet.description,
    country: c.snippet.country,
    createdAt: c.snippet.publishedAt,
    url: `https://youtube.com/channel/${c.id}`,
    statistics: c.statistics,
    uploadsPlaylistId: c.contentDetails?.relatedPlaylists?.uploads,
    privacyStatus: c.status?.privacyStatus,
    madeForKids: c.status?.madeForKids,
  });
}

async function videoStatus({ videoId }) {
  const data = await api(`${YT}/videos`, {
    params: { part: "snippet,status,processingDetails,statistics,contentDetails", id: videoId },
  });
  const v = data.items?.[0];
  if (!v) throw new Error("Video not found (or it belongs to another channel)");
  return json({
    id: v.id,
    url: `https://youtube.com/watch?v=${v.id}`,
    title: v.snippet.title,
    description: v.snippet.description,
    tags: v.snippet.tags,
    publishedAt: v.snippet.publishedAt,
    duration: v.contentDetails?.duration,
    privacyStatus: v.status.privacyStatus,
    scheduledPublishAt: v.status.publishAt || null,
    uploadStatus: v.status.uploadStatus,
    rejectionReason: v.status.rejectionReason,
    failureReason: v.status.failureReason,
    madeForKids: v.status.madeForKids,
    processing: v.processingDetails?.processingStatus,
    statistics: v.statistics,
  });
}

async function listVideos({ maxResults, pageToken }) {
  const ch = await api(`${YT}/channels`, { params: { part: "contentDetails", mine: true } });
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error("Could not find the uploads playlist");
  const page = await api(`${YT}/playlistItems`, {
    params: { part: "contentDetails", playlistId: uploads, maxResults, pageToken },
  });
  const ids = (page.items || []).map((i) => i.contentDetails.videoId);
  if (!ids.length) return json({ videos: [], nextPageToken: null });
  const vids = await api(`${YT}/videos`, {
    params: { part: "snippet,statistics,status,contentDetails", id: ids.join(",") },
  });
  return json({
    nextPageToken: page.nextPageToken || null,
    totalResults: page.pageInfo?.totalResults,
    videos: (vids.items || []).map((v) => ({
      id: v.id,
      title: v.snippet.title,
      publishedAt: v.snippet.publishedAt,
      privacyStatus: v.status.privacyStatus,
      scheduledPublishAt: v.status.publishAt || null,
      duration: v.contentDetails?.duration,
      views: v.statistics?.viewCount,
      likes: v.statistics?.likeCount,
      comments: v.statistics?.commentCount,
    })),
  });
}

async function updateVideo(args) {
  const { videoId, title, description, tags, privacy, madeForKids, publishAt, cancelSchedule, categoryId } = args;
  const cur = await api(`${YT}/videos`, { params: { part: "snippet,status", id: videoId } });
  const v = cur.items?.[0];
  if (!v) throw new Error("Video not found (or it belongs to another channel)");
  const snippet = {
    title: title ?? v.snippet.title,
    description: description ?? v.snippet.description,
    tags: tags ?? v.snippet.tags ?? [],
    categoryId: categoryId ?? v.snippet.categoryId,
  };
  const status = {
    privacyStatus: privacy ?? v.status.privacyStatus,
    selfDeclaredMadeForKids: madeForKids ?? v.status.selfDeclaredMadeForKids,
  };
  if (publishAt) {
    if (v.status.privacyStatus === "public") throw new Error("Only a private video that was never published can be scheduled");
    if (new Date(publishAt) <= new Date()) throw new Error("publishAt must be in the future");
    status.privacyStatus = "private";
    status.publishAt = new Date(publishAt).toISOString();
  } else if (v.status.publishAt && !cancelSchedule && status.privacyStatus === "private") {
    status.publishAt = v.status.publishAt; // keep the existing schedule
  }
  await api(`${YT}/videos`, {
    method: "PUT",
    params: { part: "snippet,status" },
    body: { id: videoId, snippet, status },
  });
  const sched = status.publishAt ? `, goes public at ${status.publishAt}` : "";
  return `Updated ${videoId}: "${snippet.title}" (${status.privacyStatus}${sched})`;
}

async function deleteVideo({ videoId, confirm }) {
  if (confirm !== true) throw new Error("Set confirm to true. Deleting a video cannot be undone.");
  await api(`${YT}/videos`, { method: "DELETE", params: { id: videoId } });
  return `Deleted video ${videoId}`;
}

async function listScheduled() {
  const all = [];
  let pageToken;
  const ch = await api(`${YT}/channels`, { params: { part: "contentDetails", mine: true } });
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  for (let i = 0; i < 4; i++) {
    const page = await api(`${YT}/playlistItems`, {
      params: { part: "contentDetails", playlistId: uploads, maxResults: 50, pageToken },
    });
    const ids = (page.items || []).map((x) => x.contentDetails.videoId);
    if (ids.length) {
      const vids = await api(`${YT}/videos`, { params: { part: "snippet,status", id: ids.join(",") } });
      for (const v of vids.items || []) {
        if (v.status.publishAt) all.push({ id: v.id, title: v.snippet.title, publishAt: v.status.publishAt });
      }
    }
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  all.sort((a, b) => a.publishAt.localeCompare(b.publishAt));
  return json({ scheduled: all });
}

// ---------- thumbnails ----------

async function setThumbnail({ videoId, imageUrl }) {
  if (!imageUrl.startsWith("https://")) throw new Error("imageUrl must use https");
  const img = await fetch(imageUrl);
  if (!img.ok) throw new Error(`Could not download image (${img.status})`);
  const type = img.headers.get("content-type") || "image/jpeg";
  if (!/image\/(jpeg|png)/.test(type)) throw new Error(`Thumbnail must be JPEG or PNG (got ${type})`);
  const bytes = await img.arrayBuffer();
  if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("Thumbnail must be under 2 MB");
  const res = await fetch(
    `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
    { method: "POST", headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": type }, body: bytes },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(explain(res.status, data) + " (Custom thumbnails need a phone-verified channel.)");
  return `Thumbnail set for ${videoId}`;
}

// ---------- playlists ----------

async function listPlaylists({ maxResults, pageToken }) {
  const data = await api(`${YT}/playlists`, {
    params: { part: "snippet,status,contentDetails", mine: true, maxResults, pageToken },
  });
  return json({
    nextPageToken: data.nextPageToken || null,
    playlists: (data.items || []).map((p) => ({
      id: p.id,
      title: p.snippet.title,
      privacyStatus: p.status?.privacyStatus,
      videoCount: p.contentDetails?.itemCount,
    })),
  });
}

async function createPlaylist({ title, description, privacy }) {
  const data = await api(`${YT}/playlists`, {
    method: "POST",
    params: { part: "snippet,status" },
    body: { snippet: { title, description }, status: { privacyStatus: privacy } },
  });
  return `Created playlist "${title}" (id: ${data.id})`;
}

async function addToPlaylist({ playlistId, videoId }) {
  const data = await api(`${YT}/playlistItems`, {
    method: "POST",
    params: { part: "snippet" },
    body: { snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } } },
  });
  return `Added ${videoId} to playlist ${playlistId} (item id: ${data.id})`;
}

// ---------- setup check ----------

const WANTED_SCOPES = [
  "https://www.googleapis.com/auth/youtube",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
];

async function checkSetup() {
  const token = await accessToken();
  const info = await (await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${token}`)).json();
  const granted = (info.scope || "").split(" ");
  const out = {
    googleSignIn: "ok",
    missingScopes: WANTED_SCOPES.filter((s) => !granted.includes(s)),
  };
  try {
    const c = (await api(`${YT}/channels`, { params: { part: "snippet", mine: true } })).items?.[0];
    out.youtubeDataApi = "ok";
    out.channel = c ? `${c.snippet.title} (${c.id})` : "NO CHANNEL on this Google account - pick the Oddline channel when signing in";
  } catch (e) {
    out.youtubeDataApi = e.message;
  }
  try {
    const d = iso(new Date(Date.now() - 7 * 86400000));
    await api(YT_ANALYTICS, { params: { ids: "channel==MINE", startDate: d, endDate: d, metrics: "views" } });
    out.youtubeAnalyticsApi = "ok";
  } catch (e) {
    out.youtubeAnalyticsApi = e.message;
  }
  return json(out);
}

// ---------- analytics ----------

const iso = (d) => d.toISOString().slice(0, 10);

async function analytics(args) {
  const end = args.endDate || iso(new Date());
  const start = args.startDate || iso(new Date(Date.now() - 28 * 86400000));
  const filters = [args.videoId ? `video==${args.videoId}` : null, args.filters].filter(Boolean).join(";");
  const data = await api(YT_ANALYTICS, {
    params: {
      ids: "channel==MINE",
      startDate: start,
      endDate: end,
      metrics: args.metrics,
      dimensions: args.dimensions,
      sort: args.sort,
      maxResults: args.maxResults,
      filters: filters || undefined,
    },
  });
  const cols = (data.columnHeaders || []).map((c) => c.name);
  return json({
    startDate: start,
    endDate: end,
    columns: cols,
    rows: (data.rows || []).map((r) => Object.fromEntries(r.map((x, i) => [cols[i], x]))),
  });
}

// ---------- comments ----------

async function listComments({ videoId, maxResults, pageToken, order }) {
  const data = await api(`${YT}/commentThreads`, {
    params: { part: "snippet", videoId, maxResults, pageToken, order, textFormat: "plainText" },
  });
  return json({
    nextPageToken: data.nextPageToken || null,
    comments: (data.items || []).map((t) => {
      const c = t.snippet.topLevelComment;
      return {
        threadId: t.id,
        commentId: c.id,
        author: c.snippet.authorDisplayName,
        text: c.snippet.textDisplay,
        likes: c.snippet.likeCount,
        publishedAt: c.snippet.publishedAt,
        replyCount: t.snippet.totalReplyCount,
      };
    }),
  });
}

async function replyToComment({ parentCommentId, text }) {
  const data = await api(`${YT}/comments`, {
    method: "POST",
    params: { part: "snippet" },
    body: { snippet: { parentId: parentCommentId, textOriginal: text } },
  });
  return `Reply posted (comment id: ${data.id})`;
}

// ---------- server ----------

const wrap = (fn) => async (args) => {
  try {
    return { content: [{ type: "text", text: await fn(args) }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e.message }] };
  }
};

function buildServer(origin) {
  const server = new McpServer({ name: "oddline", version: "4.0.0" });
  registerSocialTools(server, wrap, origin);

  server.registerTool(
    "upload_short",
    {
      description:
        "Upload a vertical or square video (up to 3 minutes) from a direct https link. " +
        "Pass publishAt to schedule it. By default the same video is ALSO posted to Instagram (reel) and TikTok with the same title, description and tags, " +
        "live or at the same scheduled time (private/unlisted uploads without a schedule are not cross-posted). " +
        "Confirm title, privacy and schedule with the user before calling.",
      inputSchema: { videoUrl: z.string().url(), ...details, ...crossPostFields },
    },
    wrap(async (a) => (await uploadFromLink(a)) + (await crossPost(origin, a))),
  );

  server.registerTool(
    "start_upload",
    {
      description:
        "For an MP4 attached in chat: returns a one-time YouTube upload URL. " +
        "Then send the file with: curl -X PUT -H 'Content-Type: video/mp4' --data-binary @FILE 'URL'. " +
        "To also post it to Instagram and TikTok (same caption, tags, schedule) pass videoUrl: a public https link to the same video, because those platforms need a link. Without it only YouTube gets the video.",
      inputSchema: { sizeBytes: z.number().int().positive(), videoUrl: z.string().url().optional(), ...details, ...crossPostFields },
    },
    wrap(async (args) => {
      const url = await createSession(args, "video/mp4", args.sizeBytes);
      return url + (args.videoUrl ? await crossPost(origin, args) : "");
    }),
  );

  server.registerTool(
    "check_setup",
    {
      description:
        "Health check: confirms Google sign-in works, which channel is connected, that the YouTube Data and Analytics APIs are enabled, and lists any missing permissions.",
      inputSchema: {},
    },
    wrap(checkSetup),
  );

  server.registerTool(
    "list_scheduled",
    {
      description: "List videos that are scheduled to go public, soonest first (checks the latest 200 uploads).",
      inputSchema: {},
    },
    wrap(listScheduled),
  );

  server.registerTool(
    "set_thumbnail",
    {
      description: "Set a custom thumbnail from a direct https link to a JPEG or PNG under 2 MB (1280x720 recommended).",
      inputSchema: { videoId: z.string(), imageUrl: z.string().url() },
    },
    wrap(setThumbnail),
  );

  server.registerTool(
    "list_playlists",
    {
      description: "List the channel's playlists with their ids and video counts.",
      inputSchema: { maxResults: z.number().int().min(1).max(50).default(25), pageToken: z.string().optional() },
    },
    wrap(listPlaylists),
  );

  server.registerTool(
    "create_playlist",
    {
      description: "Create a playlist on the channel.",
      inputSchema: {
        title: z.string().min(1).max(150),
        description: z.string().max(5000).default(""),
        privacy: z.enum(["private", "unlisted", "public"]).default("public"),
      },
    },
    wrap(createPlaylist),
  );

  server.registerTool(
    "add_to_playlist",
    {
      description: "Add a video to one of the channel's playlists.",
      inputSchema: { playlistId: z.string(), videoId: z.string() },
    },
    wrap(addToPlaylist),
  );

  server.registerTool(
    "channel_info",
    {
      description:
        "Show which YouTube channel this connection controls: name, channel ID, URL, subscriber / view / video counts.",
      inputSchema: {},
    },
    wrap(channelInfo),
  );

  server.registerTool(
    "list_videos",
    {
      description:
        "List the channel's uploaded videos, newest first, with privacy status and view / like / comment counts. " +
        "Use nextPageToken to get more.",
      inputSchema: {
        maxResults: z.number().int().min(1).max(50).default(25),
        pageToken: z.string().optional(),
      },
    },
    wrap(listVideos),
  );

  server.registerTool(
    "video_status",
    {
      description:
        "Full details for one video: title, description, tags, privacy, processing / upload status, duration and statistics.",
      inputSchema: { videoId: z.string() },
    },
    wrap(videoStatus),
  );

  server.registerTool(
    "update_video",
    {
      description:
        "Change a video's title, description, tags, privacy, category or made-for-kids setting, or schedule / reschedule / cancel " +
        "its publish time (publishAt). Only the fields you pass are changed. " +
        "Confirm with the user before making a video public.",
      inputSchema: {
        videoId: z.string(),
        title: z.string().min(1).max(100).optional(),
        description: z.string().max(5000).optional(),
        tags: z.array(z.string()).optional(),
        privacy: z.enum(["private", "unlisted", "public"]).optional(),
        madeForKids: z.boolean().optional(),
        categoryId: z.string().optional(),
        publishAt: details.publishAt,
        cancelSchedule: z.boolean().optional().describe("Remove an existing scheduled publish time"),
      },
    },
    wrap(updateVideo),
  );

  server.registerTool(
    "delete_video",
    {
      description:
        "Permanently delete a video from the channel. Cannot be undone. Always ask the user to confirm first, " +
        "then call with confirm set to true.",
      inputSchema: { videoId: z.string(), confirm: z.boolean() },
    },
    wrap(deleteVideo),
  );

  server.registerTool(
    "analytics_report",
    {
      description:
        "YouTube Analytics report for the channel (or one video via videoId). Defaults to the last 28 days. " +
        "metrics is a comma-separated list, e.g. views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes,comments,shares. " +
        "dimensions is optional, e.g. day, video, country, insightTrafficSourceType, deviceType. " +
        "For a per-video ranking use dimensions=video with sort=-views. " +
        "Audience retention: videoId + dimensions=elapsedVideoTimeRatio + metrics=audienceWatchRatio,relativeRetentionPerformance. " +
        "Shorts vs long-form: dimensions=creatorContentType. Revenue (if monetized): estimatedRevenue,cpm. Dates are YYYY-MM-DD.",
      inputSchema: {
        metrics: z.string().default("views,estimatedMinutesWatched,averageViewDuration,subscribersGained"),
        dimensions: z.string().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        videoId: z.string().optional(),
        filters: z.string().optional().describe("Extra analytics filters, e.g. country==US"),
        sort: z.string().optional().describe("e.g. -views for most viewed first"),
        maxResults: z.number().int().min(1).max(200).optional(),
      },
    },
    wrap(analytics),
  );

  server.registerTool(
    "list_comments",
    {
      description: "List top-level comments on a video.",
      inputSchema: {
        videoId: z.string(),
        maxResults: z.number().int().min(1).max(100).default(20),
        order: z.enum(["time", "relevance"]).default("time"),
        pageToken: z.string().optional(),
      },
    },
    wrap(listComments),
  );

  server.registerTool(
    "reply_to_comment",
    {
      description:
        "Reply to a comment on the channel's video as the channel. Show the user the reply text and get approval before posting.",
      inputSchema: { parentCommentId: z.string(), text: z.string().min(1).max(10000) },
    },
    wrap(replyToComment),
  );

  return server;
}

function secretMatches(given, expected) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async (req, context) => {
  const secret = process.env.MCP_SECRET?.trim();
  if (!secret) return new Response("No secret loaded", { status: 500 });
  if (!secretMatches(context.params.secret, secret)) return new Response("Not found", { status: 404 });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await buildServer(new URL(req.url).origin).connect(transport);
  return transport.handleRequest(req);
};
