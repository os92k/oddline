// Runs every hour on the published site, so history and events keep building
// even when nobody has the dashboard open.
import { collect, record } from "../lib/dashboard-data.mjs";

export const config = { schedule: "@hourly" };

export default async () => {
  await record(await collect());
  return new Response("ok");
};
