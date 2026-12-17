// Run once on your computer (Node 18+):
//   node get-token.mjs YOUR_CLIENT_ID YOUR_CLIENT_SECRET
// Use a "Desktop app" OAuth client from your Google Cloud project.
// When Google asks which account/channel to use, pick the ODDLINE channel.
import http from "node:http";

const [id, secret] = process.argv.slice(2);
if (!id || !secret) {
  console.error("Usage: node get-token.mjs CLIENT_ID CLIENT_SECRET");
  process.exit(1);
}
const redirect = "http://127.0.0.1:5555";
const scopes = [
  "https://www.googleapis.com/auth/youtube",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
];
const url =
  "https://accounts.google.com/o/oauth2/v2/auth?" +
  new URLSearchParams({
    client_id: id,
    redirect_uri: redirect,
    response_type: "code",
    scope: scopes.join(" "),
    access_type: "offline",
    prompt: "consent select_account",
  });

const server = http.createServer(async (req, res) => {
  const params = new URL(req.url, redirect).searchParams;
  if (params.get("error")) {
    console.error("Google returned an error:", params.get("error"));
    res.end("Sign-in failed. Check the terminal.");
    return server.close();
  }
  const code = params.get("code");
  if (!code) return res.end("Waiting for Google...");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: "authorization_code" }),
  });
  const data = await r.json();
  if (!data.refresh_token) {
    console.error("No refresh token returned:", data);
    res.end("Failed. Check the terminal.");
    return server.close();
  }
  const granted = (data.scope || "").split(" ");
  const missing = scopes.filter((s) => !granted.includes(s));
  if (missing.length) console.warn("\nWARNING - these permissions were NOT ticked:\n  " + missing.join("\n  "));
  console.log("\nPut these in Netlify > Site configuration > Environment variables:\n");
  console.log(`YT_CLIENT_ID=${id}`);
  console.log(`YT_CLIENT_SECRET=${secret}`);
  console.log(`YT_REFRESH_TOKEN=${data.refresh_token}`);
  res.end("Done. Go back to the terminal.");
  server.close();
});
server.listen(5555, "127.0.0.1", () => console.log("Open this link in your browser:\n\n" + url + "\n"));
