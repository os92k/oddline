# ODDLINE setup guide (YouTube + Instagram + TikTok)

Do the steps in order. Anything in CAPITALS is a Netlify environment variable.
Replace `YOUR-SITE` with your Netlify address, e.g. `https://oddline.netlify.app` (no slash at the end).

## 0. Deploy the code
Push this repo to GitHub. Netlify rebuilds automatically.
New files need no extra settings: functions in `netlify/functions` are picked up, and the two scheduled
functions (`scheduler` every minute, `dashboard-snapshot` every hour) start by themselves.

## 1. Core variables (Netlify > Site configuration > Environment variables)
| Variable | Value |
|---|---|
| `MCP_SECRET` | the long random string you already have (also your dashboard key) |
| `SITE_URL` | `https://YOUR-SITE` |

Your MCP link stays the same: `https://YOUR-SITE/mcp/<MCP_SECRET>`.

## 2. YouTube (already working)
Keep `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`.
To reconnect: `node get-token.mjs CLIENT_ID CLIENT_SECRET`, sign in, choose the ODDLINE channel, tick every permission,
paste the new `YT_REFRESH_TOKEN` into Netlify and redeploy.

## 3. Instagram
Requirements: an Instagram **Business or Creator** account (Settings > Account type), not Personal.

1. Go to https://developers.facebook.com > My Apps > Create App. Choose the "Other" / business type that offers the **Instagram** product.
2. In the app add the product **Instagram** > **API setup with Instagram login**.
3. App roles > Roles (or Instagram testers): add your Instagram account and accept the invite in Instagram
   (Settings > Website permissions / Apps and websites > Tester invites). In development mode this is enough for your own account; no App Review needed.
4. Instagram > API setup with Instagram login > **Business login settings**: add the OAuth redirect URI
   `https://YOUR-SITE/api/connect/instagram/callback`
5. Copy the **Instagram app ID** and **Instagram app secret** (shown on the same API setup page; they are not always the same as the main Meta app ID).
6. Netlify variables: `IG_APP_ID`, `IG_APP_SECRET`. Redeploy.
7. Open `https://YOUR-SITE/dashboard.html`, enter your key, click the **Instagram** icon > **Connect Instagram**, accept all permissions.
   The token lasts 60 days and is refreshed automatically.

Limits: 100 API posts per 24 hours. Video must be a public direct link (MP4/MOV, H.264 video, AAC audio). Reels up to 15 minutes.

### Newer Meta apps: Unified Login
If the dashboard says Instagram login is not available for your app, do this instead of steps 3-5:
1. The Instagram account must be Business or Creator and be in your business portfolio.
2. **API setup with Unified login** > **Create a new configuration** (system user token, expiry Never, Instagram account). Copy the configuration ID.
   Permissions in the configuration: `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments` and
   **`instagram_manage_insights`**. Without the last one, likes and comments work but views stay empty
   (the dashboard shows "Views unavailable"). In this mode the code's `IG_SCOPES` list is not used: only the configuration counts.
   The system user also needs insights access to the Instagram account in Business Settings.
3. Register `https://YOUR-SITE/api/connect/instagram/callback` as the redirect URL.
4. Netlify variables: `IG_CONFIG_ID` (configuration ID), `IG_APP_ID` and `IG_APP_SECRET` (from App settings > Basic). Redeploy, then Connect from the dashboard.

Account insights may be unavailable with this login.

## 4. TikTok
1. https://developers.tiktok.com > Manage apps > Connect an app.
2. Add products **Login Kit** and **Content Posting API** (turn on **Direct Post**). Add **Display API** if it is offered separately.
3. Scopes: `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`, `video.publish`, `video.upload`.
4. Login Kit > Redirect URI: `https://YOUR-SITE/api/connect/tiktok/callback`
5. While the app is unaudited, use Sandbox / add your TikTok account as a target user so you can log in.
6. Netlify variables: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`. Redeploy.
7. Dashboard > **TikTok** icon > **Connect TikTok**.

Important: until TikTok audits your app, every post is forced to **private** (`SELF_ONLY`). After the audit passes, set
`TIKTOK_DEFAULT_PRIVACY=PUBLIC_TO_EVERYONE` so auto cross-posts go public. Apply for the audit in the developer portal
(Content Posting API > audit). TikTok has no comments API, so the dashboard shows no TikTok comments.

Optional: `TIKTOK_PULL_FROM_URL=true` makes TikTok download the video itself, but only after you verify your video host domain in the portal.
Default is to upload the file from the server, which needs no verification.

## 4b. TikTok through Buffer (recommended: TikTok won't audit a personal app)
TikTok only approves apps that other people use, so ODDLINE can't post publicly by itself. Buffer's app is already approved,
so ODDLINE hands TikTok posts to Buffer. ODDLINE keeps the full TikTok queue ("Up next"); Buffer only ever holds
`BUFFER_MAX_QUEUED` posts (free plan limit: 10 per channel). Every `BUFFER_CHECK_MINUTES` (default 120) ODDLINE checks Buffer with
one request: posts Buffer published are marked published here, and Buffer is topped back up with the next posts.
A new TikTok post is also sent straight away if Buffer has room.

1. Make a free Buffer account at https://buffer.com and connect your TikTok account (Buffer may ask for a TikTok **Business** account:
   TikTok app > Settings > Account > Switch to Business account).
2. In Buffer, open the TikTok channel settings and make sure posts publish **automatically** (not as phone notifications).
3. Create an API key at https://publish.buffer.com/settings/api. Give it read + write for **posts** and **assets**.
4. Netlify variables, then redeploy:

| Variable | Value |
|---|---|
| `BUFFER_API_KEY` | the key from step 3 (this turns the Buffer route on) |
| `BUFFER_MAX_QUEUED` | optional, default `10` (Buffer free plan limit per channel) |
| `BUFFER_CHECK_MINUTES` | optional, default `120` (min 5). Free API budget is 1,000 requests per channel per month (up to 3,000 with 3 channels): 120 minutes uses ~360, plus ~3 per post |
| `BUFFER_ORG_ID`, `BUFFER_TIKTOK_CHANNEL_ID` | optional: skip the automatic lookups |
| `TIKTOK_VIA_BUFFER` | optional: set `false` to switch back to the TikTok API without removing the key |

5. Ask your AI to run `check_social_setup`: `buffer` should say ok. `buffer_feed_now` runs the check immediately.

Notes: posts go out at their `publishAt` time, or about 5 minutes after Buffer has room if that time has passed.
Privacy, duet and stitch follow Buffer's TikTok settings. `tt_post` with `mode: draft` still uses the TikTok API (inbox draft).
Connecting more channels in Buffer (up to 3 on free) also raises the monthly API budget.
To cancel a post that is already in Buffer, delete it in Buffer.

## 5. Video links (needed for Instagram and TikTok)
Both platforms take a public direct https link to the MP4. Google Drive/Dropbox share pages do not work.
Use storage that gives a plain file URL (Cloudflare R2, Supabase Storage, S3, Bunny, GitHub release asset).
When the AI cross-posts, it uses the same `videoUrl` it gives to `upload_short`.

## 6. Test
Ask your AI (connected to the MCP link):
1. `check_social_setup` should show both accounts as ok.
2. `ig_post` a private-ish test reel scheduled 5 minutes ahead, then `queue_list`, then wait and `queue_get`.
3. `upload_short` with a `publishAt` 10 minutes ahead: check that YouTube, Instagram and TikTok all show the same schedule.

## How cross-posting works
`upload_short` uploads to YouTube, then queues the same video on Instagram (reel) and TikTok.
Caption = title + blank line + description + blank line + tags as hashtags (max 2200 characters).
Schedule: same `publishAt`, or immediately if none. Not cross-posted: private/unlisted YouTube uploads with no schedule.
Turn off per upload with `crossPost: false`, or choose platforms with `crossPostTo: ["instagram"]`.
A failure on Instagram or TikTok never undoes the YouTube upload; the AI is told what happened.

## Troubleshooting
| Problem | Fix |
|---|---|
| Connect button says redirect URI mismatch | The URI registered in Meta/TikTok must equal `SITE_URL` + `/api/connect/<platform>/callback` exactly |
| "Could not start the publisher" | Set `SITE_URL`, redeploy |
| Post stays "scheduled" | Check Netlify > Functions > scheduler logs; the function runs every minute |
| Instagram "media could not be processed" | Link must be a direct MP4/MOV file; H.264 + AAC |
| TikTok "privacy not allowed" | Use `SELF_ONLY` until the app is audited; `tt_creator_info` lists what is allowed |
| Dashboard shows an error for one platform | Click the icon > Reconnect |
| Instagram "Views unavailable" / views stuck at 0 | The token has no insights permission. Unified Login: add `instagram_manage_insights` to the configuration, then Reconnect and accept every permission |
