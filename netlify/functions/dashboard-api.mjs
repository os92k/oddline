import { timingSafeEqual } from "node:crypto";
import { collect, loadSnapshots, saveSnapshot, buildDashboard } from "../lib/dashboard-data.mjs";

export const config = { path: "/api/dashboard" };
const FRESH_MS = 60 * 1000; // reuse a pull younger than this to save quota

function keyOk(given) {
  const expected = process.env.MCP_SECRET?.trim() || "";
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);
  return expected && a.length === b.length && timingSafeEqual(a, b);
}

export default async (req) => {
  if (!keyOk(req.headers.get("x-dashboard-key"))) return new Response("Not found", { status: 404 });
  try {
    let history = await loadSnapshots();
    const last = history[history.length - 1];
    let live;
    if (last && Date.now() - last.t < FRESH_MS) {
      const { getStore } = await import("@netlify/blobs");
      live = await getStore("oddline-dashboard").get("latest", { type: "json" });
    }
    if (!live) {
      live = await collect();
      history = await saveSnapshot(live);
    }
    return Response.json(buildDashboard(live, history), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
};
