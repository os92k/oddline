// Runs every minute: starts publishing every Instagram / TikTok post whose time has come.
// TikTok posts that go through Buffer are fed to Buffer every BUFFER_CHECK_MINUTES (default 120)
// to stay inside Buffer's free API budget (about 1,000 requests per channel per month).
import { dueIds, dispatch, cleanup, feedBuffer, bufferPostJustDue } from "../lib/queue.mjs";
import { bufferEnabled } from "../lib/buffer.mjs";

export const config = { schedule: "* * * * *" };

export default async (req) => {
  const origin = new URL(req.url).origin;
  const ids = await dueIds();
  const results = await Promise.allSettled(ids.map((id) => dispatch(id, origin)));
  for (const r of results) if (r.status === "rejected") console.error("dispatch failed:", r.reason?.message);

  let buffer = "";
  const every = Math.max(5, Number(process.env.BUFFER_CHECK_MINUTES || 120));
  // Regular top-up every BUFFER_CHECK_MINUTES, plus one check ~3 minutes after each Buffer post's time
  // so the dashboard shows it as published quickly (about 1 extra API request per post).
  const regular = Math.floor(Date.now() / 60_000) % every === 0;
  if (bufferEnabled() && (regular || (await bufferPostJustDue().catch(() => false)))) {
    try { buffer = " | " + (await feedBuffer(origin)); } catch (e) { console.error("buffer feed failed:", e.message); }
  }
  if (new Date().getMinutes() === 0) await cleanup();
  return new Response(`started ${ids.length}${buffer}`);
};
