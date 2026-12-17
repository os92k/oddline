// One-click OAuth connect for Instagram and TikTok.
//   POST/GET /api/connect/<platform>/start     (header x-dashboard-key) -> { url } to open
//   GET      /api/connect/<platform>/callback  (the platform redirects here)
import { createHmac, timingSafeEqual } from "node:crypto";
import { saveAuth, siteUrl } from "../lib/auth-store.mjs";
import { IG_SCOPES, IG_UNIFIED, igUnifiedConnect } from "../lib/instagram.mjs";
import { TT_SCOPES, ttKeys, ttTokenRequest } from "../lib/tiktok.mjs";

export const config = { path: ["/api/connect/:platform/start", "/api/connect/:platform/callback"] };

const secret = () => (process.env.MCP_SECRET || "").trim();
const sign = (platform, ts) => createHmac("sha256", secret()).update(`${platform}.${ts}`).digest("hex");
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

function page(title, body, ok = true) {
  return new Response(
    `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="background:#15171A;color:#EBE7DB;font:16px Inter,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:420px;padding:28px;text-align:center"><h1 style="color:${ok ? "#B5D46A" : "#E07A4F"};margin:0 0 10px">${title}</h1>
<p style="color:#9C988E;line-height:1.5">${body}</p><p><a style="color:#B988D5" href="/dashboard.html">Back to the dashboard</a></p></div>`,
    { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export default async (req, context) => {
  const platform = context.params.platform;
  const url = new URL(req.url);
  const origin = siteUrl(url.origin);
  const redirect = `${origin}/api/connect/${platform}/callback`;
  if (!["instagram", "tiktok"].includes(platform)) return new Response("Not found", { status: 404 });

  if (url.pathname.endsWith("/start")) {
    if (!safeEq(req.headers.get("x-dashboard-key") || "", secret()) || !secret()) return new Response("Not found", { status: 404 });
    try {
      const ts = Date.now();
      const state = `${ts}.${sign(platform, ts)}`;
      let auth;
      if (platform === "instagram") {
        if (!process.env.IG_APP_ID || !process.env.IG_APP_SECRET) throw new Error("Missing IG_APP_ID / IG_APP_SECRET in Netlify environment variables");
        auth = IG_UNIFIED
          ? "https://www.facebook.com/v27.0/dialog/oauth?" + new URLSearchParams({ client_id: process.env.IG_APP_ID, config_id: process.env.IG_CONFIG_ID.trim(), redirect_uri: redirect, response_type: "code", override_default_response_type: "true", state })
          : "https://www.instagram.com/oauth/authorize?" + new URLSearchParams({ client_id: process.env.IG_APP_ID, redirect_uri: redirect, response_type: "code", scope: IG_SCOPES.join(","), state });
      } else {
        auth = "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({ client_key: ttKeys().key, scope: TT_SCOPES.join(","), response_type: "code", redirect_uri: redirect, state });
      }
      return Response.json({ url: auth, redirectUri: redirect });
    } catch (e) {
      return Response.json({ error: e.message, redirectUri: redirect }, { status: 500 });
    }
  }

  // callback
  const err = url.searchParams.get("error_description") || url.searchParams.get("error_reason") || url.searchParams.get("error");
  if (err) return page("Connection canceled", err, false);
  const [ts, sig] = String(url.searchParams.get("state") || "").split(".");
  if (!ts || !sig || !safeEq(sig, sign(platform, ts)) || Date.now() - Number(ts) > 15 * 60_000) return page("Link expired", "Start the connection again from the dashboard.", false);
  const code = (url.searchParams.get("code") || "").replace(/#_$/, "");
  try {
    if (platform === "instagram" && IG_UNIFIED) {
      await igUnifiedConnect(code, redirect);
    } else if (platform === "instagram") {
      const short = await (await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        body: new URLSearchParams({ client_id: process.env.IG_APP_ID, client_secret: process.env.IG_APP_SECRET, grant_type: "authorization_code", redirect_uri: redirect, code }),
      })).json();
      const first = short.data?.[0] || short;
      if (!first.access_token) throw new Error(short.error_message || JSON.stringify(short));
      const long = await (await fetch(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(process.env.IG_APP_SECRET)}&access_token=${encodeURIComponent(first.access_token)}`)).json();
      if (!long.access_token) throw new Error(long.error?.message || JSON.stringify(long));
      await saveAuth("instagram", { access_token: long.access_token, user_id: String(first.user_id), expires_at: Date.now() + (long.expires_in || 5184000) * 1000 });
    } else {
      await saveAuth("tiktok", await ttTokenRequest({ grant_type: "authorization_code", code: decodeURIComponent(code), redirect_uri: redirect }));
    }
    return page("Connected", `${platform === "instagram" ? "Instagram" : "TikTok"} is now linked to ODDLINE. You can close this tab.`);
  } catch (e) {
    return page("Connection failed", e.message, false);
  }
};
