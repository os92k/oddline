// Runs every hour on the published site so 48-hour changes can be calculated.
import { collect, saveSnapshot } from "../lib/dashboard-data.mjs";

export const config = { schedule: "@hourly" };

export default async () => {
  const s = await collect();
  await saveSnapshot(s);
  return new Response("ok");
};
