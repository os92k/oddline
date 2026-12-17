// Background function (name ends in -background): up to 15 minutes to upload and publish one queued post.
import { timingSafeEqual } from "node:crypto";
import { processPost } from "../lib/queue.mjs";

export default async (req) => {
  const given = Buffer.from(req.headers.get("x-queue-key") || "");
  const want = Buffer.from((process.env.MCP_SECRET || "").trim());
  if (!want.length || given.length !== want.length || !timingSafeEqual(given, want)) return new Response("Not found", { status: 404 });
  const { id } = await req.json();
  await processPost(id);
  return new Response("ok");
};
