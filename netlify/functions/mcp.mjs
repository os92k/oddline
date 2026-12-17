import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export const config = { path: "/mcp/:secret" };
const MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";

const details = {
  title: z.string().min(1).max(100),
  description: z.string().max(5000).default(""),
  tags: z.array(z.string()).default([]),
  privacy: z.enum(["private", "unlisted", "public"]).default("private"),
  madeForKids: z.boolean(),
  aiGenerated: z.boolean().describe("Realistic altered or AI-generated content"),
};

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
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error}`);
  return data.access_token;
}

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
  return `Uploaded as ${args.privacy}: https://youtube.com/shorts/${result.id}`;
}

async function videoStatus({ videoId }) {
  const res = await fetch(
    "https://www.googleapis.com/youtube/v3/videos?part=snippet,status,processingDetails&id=" +
      encodeURIComponent(videoId),
    { headers: { Authorization: `Bearer ${await accessToken()}` } },
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message);
  const v = data.items?.[0];
  if (!v) throw new Error("Video not found");
  return JSON.stringify({
    title: v.snippet.title,
    ...v.status,
    processing: v.processingDetails?.processingStatus,
  });
}

const wrap = (fn) => async (args) => {
  try {
    return { content: [{ type: "text", text: await fn(args) }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e.message }] };
  }
};

function buildServer() {
  const server = new McpServer({ name: "youtube-shorts", version: "1.1.0" });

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
    "video_status",
    {
      description: "Check the processing and privacy status of an uploaded video.",
      inputSchema: { videoId: z.string() },
    },
    wrap(videoStatus),
  );

  return server;
}

export default async (req, context) => {
  const secret = process.env.MCP_SECRET?.trim();
  if (!secret) return new Response("No secret loaded", { status: 500 });
  if (context.params.secret !== secret) return new Response("Secret does not match", { status: 404 });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await buildServer().connect(transport);
  return transport.handleRequest(req);
};
