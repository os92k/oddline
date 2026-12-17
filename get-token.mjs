// Run once on your computer: node get-token.mjs CLIENT_ID CLIENT_SECRET
import http from "node:http";
const [id, secret] = process.argv.slice(2);
const redirect = "http://127.0.0.1:5555";
const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
  client_id: id, redirect_uri: redirect, response_type: "code",
  scope: [
    "https://www.googleapis.com/auth/youtube",
    "https://www.googleapis.com/auth/youtube.force-ssl",
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/yt-analytics.readonly",
    "https://www.googleapis.com/auth/yt-analytics-monetary.readonly",
  ].join(" "),
  access_type: "offline", prompt: "consent",
});
const server = http.createServer(async (req, res) => {
  const code = new URL(req.url, redirect).searchParams.get("code");
  if (!code) return res.end("Waiting for Google...");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: "authorization_code" }),
  });
  const data = await r.json();
  console.log(data.refresh_token ? `\nYT_REFRESH_TOKEN=${data.refresh_token}` : data);
  res.end("Done. Go back to the terminal.");
  server.close();
});
server.listen(5555, "127.0.0.1", () => console.log("Open this link:\n" + url));
