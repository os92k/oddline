// Tokens for Instagram and TikTok live here (Netlify Blobs), so they can be
// refreshed automatically without you editing environment variables.
import { getStore } from "@netlify/blobs";

const s = () => getStore({ name: "oddline-auth", consistency: "strong" });
export const loadAuth = async (key) => (await s().get(key, { type: "json" })) ?? null;
export const saveAuth = (key, value) => s().setJSON(key, value);
export const clearAuth = (key) => s().delete(key);

// Public base URL of this site (needed for OAuth redirect and background jobs).
export function siteUrl(fallbackOrigin) {
  return (process.env.SITE_URL || process.env.URL || fallbackOrigin || "").replace(/\/+$/, "");
}
