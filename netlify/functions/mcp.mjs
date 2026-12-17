import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export const config = { path: "/mcp/:secret" };
const MAX_BYTES = 100 * 1024 * 1024;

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

async function upload({ videoUrl, title, description, tags, privacy, madeForKids, aiGenerated }) {
  if (!videoUrl.startsWith("https://")) throw new Error("videoUrl must use https");
  const video = await fetch(videoUrl);
  if (!video.ok) throw new Error(`Could not download video (${video.status})`);
  const type = video.headers.get("content-type") || "video/mp4";
  if (type.includes("text/html")) throw new Error("Link returns a web page, not a video file");
  if (Number(video.headers.get("content-length")) > MAX_BYTES) throw new Error("Video is over 100 MB");
  const bytes = await video.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Error("Video is over 100 MB");

  const start = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        "Content-Type": "application/json",
        "X-Upload-Content-Type": type,
        "X-Upload-Content-Length": String(bytes.byteLength),
      },
      body: JSON.stringify({
        snippet: { title, description, tags, categoryId: "22" },
        status: {
          privacyStatus: privacy,
          selfDeclaredMadeForKids: madeForKids,
          containsSyntheticMedia: aiGenerated,
        },
      }),
    },
  );
  if (!start.ok) throw new Error(`YouTube rejected the upload: ${await start.text()}`);
  const done = await fetch(start.headers.get("location"), {
    method: "PUT",
    headers: { "Content-Type": type },
    body: bytes,
  });
  const result = await done.json();
  if (!done.ok) throw new Error(`Upload failed: ${JSON.stringify(result)}`);
  return `Uploaded as ${privacy}: https://youtube.com/shorts/${result.id}`;
}

function buildServer() {
  const server = new McpServer({ name: "youtube-shorts", version: "1.0.0" });
  server.registerTool(
    "upload_short",
    {
      description:
        "Upload a vertical or square video (up to 3 minutes) to the user's YouTube channel. " +
        "Confirm title and privacy with the user before calling.",
      inputSchema: {
        videoUrl: z.string().url().describe("Direct https link to the video file"),
        title: z.string().min(1).max(100),
        description: z.string().max(5000).default(""),
        tags: z.array(z.string()).default([]),
        privacy: z.enum(["private", "unlisted", "public"]).default("private"),
        madeForKids: z.boolean(),
        aiGenerated: z.boolean().describe("Realistic altered or AI-generated content"),
      },
    },
    async (args) => {
      try {
        return { content: [{ type: "text", text: await upload(args) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    },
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
