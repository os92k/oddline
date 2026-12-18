import { timingSafeEqual } from "node:crypto";
import { record, loadState, buildDashboard, clearEvents } from "../lib/dashboard-data.mjs";
import { PLATFORMS } from "../lib/platforms.mjs";
import { listPosts } from "../lib/queue.mjs";

export const config = { path: "/api/dashboard" };

function keyOk(given) {
  const expected = process.env.MCP_SECRET?.trim() || "";
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);
  return expected && a.length === b.length && timingSafeEqual(a, b);
}

// Posts waiting in our own queue (Instagram / TikTok scheduling).
async function queueFor(platform) {
  if (platform === "youtube") return [];
  const keep = Date.now() - 7 * 86400_000;
  return (await listPosts({ platform }))
    .filter((p) => ["scheduled", "processing", "in_buffer"].includes(p.status) || (p.status === "failed" && new Date(p.updatedAt || p.createdAt).getTime() > keep))
    .map((p) => ({
      id: p.id, kind: p.kind, status: p.status, publishAt: p.result?.bufferDueAt || p.publishAt, via: p.payload?.via || null,
      title: (p.payload?.caption || "").split("\n")[0].slice(0, 90) || `${p.kind} post`,
      error: p.error,
    }));
}

async function one(name) {
  const cfg = PLATFORMS[name];
  if (!(await cfg.configured())) return { connected: false };
  let state = await loadState(name);
  let warning = null;
  if (!state.latest || Date.now() - state.latest.t > cfg.fresh) {
    try {
      state = await record(await cfg.collect(), name);
    } catch (e) {
      if (!state.latest) return { connected: true, error: e.message };
      warning = e.message; // keep showing the last good numbers
    }
  }
  const dash = buildDashboard(state);
  dash.queue = await queueFor(name);
  dash.counts.scheduled += dash.queue.filter((q) => q.status !== "failed").length;
  if (warning) dash.warning = warning;
  if (state.latest?.viewsError) dash.notice = `Views unavailable: ${state.latest.viewsError}`;
  return { connected: true, ...dash };
}

export default async (req) => {
  if (!keyOk(req.headers.get("x-dashboard-key"))) return new Response("Not found", { status: 404 });
  try {
    if (req.method === "DELETE") {
      await Promise.all(Object.keys(PLATFORMS).map((p) => clearEvents(p)));
      return Response.json({ cleared: true });
    }
    const names = Object.keys(PLATFORMS);
    const out = await Promise.all(
      names.map((n) => one(n).catch((e) => ({ connected: true, error: e.message }))),
    );
    return Response.json({ platforms: Object.fromEntries(names.map((n, i) => [n, out[i]])) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
};
