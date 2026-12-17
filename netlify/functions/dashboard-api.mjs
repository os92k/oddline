import { timingSafeEqual } from "node:crypto";
import { collect, record, loadState, buildDashboard, clearEvents } from "../lib/dashboard-data.mjs";

export const config = { path: "/api/dashboard" };
// A pull younger than this is reused, so several open tabs don't burn YouTube quota.
const FRESH_MS = 55 * 1000;

function keyOk(given) {
  const expected = process.env.MCP_SECRET?.trim() || "";
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);
  return expected && a.length === b.length && timingSafeEqual(a, b);
}

export default async (req) => {
  if (!keyOk(req.headers.get("x-dashboard-key"))) return new Response("Not found", { status: 404 });
  try {
    if (req.method === "DELETE") {
      await clearEvents();
      return Response.json({ cleared: true });
    }
    let state = await loadState();
    if (!state.latest || Date.now() - state.latest.t > FRESH_MS) state = await record(await collect());
    return Response.json(buildDashboard(state), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
};
