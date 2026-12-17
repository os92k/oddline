import { collect } from "./dashboard-data.mjs";
import { collectInstagram, collectTikTok } from "./social-collect.mjs";
import { igConfigured } from "./instagram.mjs";
import { ttConfigured } from "./tiktok.mjs";

// A pull younger than this is reused, so several open tabs don't burn API quota.
export const PLATFORMS = {
  youtube: { fresh: 55_000, collect, configured: async () => !!process.env.YT_REFRESH_TOKEN },
  instagram: { fresh: 120_000, collect: collectInstagram, configured: igConfigured },
  tiktok: { fresh: 120_000, collect: collectTikTok, configured: ttConfigured },
};

