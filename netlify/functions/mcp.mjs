import { timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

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
};

// ---------- auth + API helpers ----------

async function accessToken() {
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
  const { title, description, tags, privacy, madeForKids, aiGenerated } = info;
  const res = await fetch(UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      "Content-Type": "application/json",
      "X-Upload-Content-Type": type,
      "X-Upload-Content-Length": String(size),
    },
    body: JSON.stringify({
      snippet: { title, description, tags, categoryId: "22" },
      status: {
        privacyStatus: privacy,
        selfDeclaredMadeForKids: madeForKids,
        containsSyntheticMedia: aiGenerated,
      },
    }),
  });
  if (!res.ok) throw new Error(`YouTube rejected the upload: ${await res.text()}`);
  return res.headers.get("location");
}

async function uploadFromLink(args) {
  if (!args.videoUrl.startsWith("https://")) throw new Error("videoUrl must use https");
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
  return `Uploaded as ${args.privacy}: https://youtube.com/shorts/${result.id} (video id: ${result.id})`;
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
      duration: v.contentDetails?.duration,
      views: v.statistics?.viewCount,
      likes: v.statistics?.likeCount,
      comments: v.statistics?.commentCount,
    })),
  });
}

async function updateVideo(args) {
  const { videoId, title, description, tags, privacy, madeForKids } = args;
  const cur = await api(`${YT}/videos`, { params: { part: "snippet,status", id: videoId } });
  const v = cur.items?.[0];
  if (!v) throw new Error("Video not found (or it belongs to another channel)");
  const snippet = {
    title: title ?? v.snippet.title,
    description: description ?? v.snippet.description,
    tags: tags ?? v.snippet.tags ?? [],
    categoryId: v.snippet.categoryId,
  };
  const status = {
    privacyStatus: privacy ?? v.status.privacyStatus,
    selfDeclaredMadeForKids: madeForKids ?? v.status.selfDeclaredMadeForKids,
  };
  await api(`${YT}/videos`, {
    method: "PUT",
    params: { part: "snippet,status" },
    body: { id: videoId, snippet, status },
  });
  return `Updated ${videoId}: "${snippet.title}" (${status.privacyStatus})`;
}

async function deleteVideo({ videoId, confirm }) {
  if (confirm !== true) throw new Error("Set confirm to true. Deleting a video cannot be undone.");
  await api(`${YT}/videos`, { method: "DELETE", params: { id: videoId } });
  return `Deleted video ${videoId}`;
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

function buildServer() {
  const server = new McpServer({ name: "youtube-shorts", version: "2.0.0" });

  server.registerTool(
    "upload_short",
    {
      description:
        "Upload a vertical or square video (up to 3 minutes) from a direct https link. " +
        "Confirm title and privacy with the user before calling.",
      inputSchema: { videoUrl: z.string().url(), ...details },
    },
    wrap(uploadFromLink),
  );

  server.registerTool(
    "start_upload",
    {
      description:
        "For an MP4 attached in chat: returns a one-time YouTube upload URL. " +
        "Then send the file with: curl -X PUT -H 'Content-Type: video/mp4' --data-binary @FILE 'URL'",
      inputSchema: { sizeBytes: z.number().int().positive(), ...details },
    },
    wrap((args) => createSession(args, "video/mp4", args.sizeBytes)),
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
        "Change a video's title, description, tags, privacy or made-for-kids setting. Only the fields you pass are changed. " +
        "Confirm with the user before making a video public.",
      inputSchema: {
        videoId: z.string(),
        title: z.string().min(1).max(100).optional(),
        description: z.string().max(5000).optional(),
        tags: z.array(z.string()).optional(),
        privacy: z.enum(["private", "unlisted", "public"]).optional(),
        madeForKids: z.boolean().optional(),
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
        "For a per-video ranking use dimensions=video with sort=-views. Dates are YYYY-MM-DD.",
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
  await buildServer().connect(transport);
  return transport.handleRequest(req);
};
