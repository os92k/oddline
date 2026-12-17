// Runs every minute: starts publishing every Instagram / TikTok post whose time has come.
import { dueIds, dispatch, cleanup } from "../lib/queue.mjs";

export const config = { schedule: "* * * * *" };

export default async (req) => {
  const origin = new URL(req.url).origin;
  const ids = await dueIds();
  const results = await Promise.allSettled(ids.map((id) => dispatch(id, origin)));
  for (const r of results) if (r.status === "rejected") console.error("dispatch failed:", r.reason?.message);
  if (new Date().getMinutes() === 0) await cleanup();
  return new Response(`started ${ids.length}`);
};
