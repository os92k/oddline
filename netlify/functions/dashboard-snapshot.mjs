// Runs every hour on the published site, so history and events keep building
// even when nobody has the dashboard open. (Also keeps Instagram / TikTok tokens refreshed.)
import { record } from "../lib/dashboard-data.mjs";
import { PLATFORMS } from "../lib/platforms.mjs";

export const config = { schedule: "@hourly" };

export default async () => {
  const report = {};
  for (const [name, cfg] of Object.entries(PLATFORMS)) {
    try {
      if (await cfg.configured()) {
        await record(await cfg.collect(), name);
        report[name] = "ok";
      }
    } catch (e) {
      report[name] = e.message;
      console.error(name, e.message);
    }
  }
  return new Response(JSON.stringify(report));
};
