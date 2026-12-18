# ODDLINE social MCP server (YouTube + Instagram + TikTok)

A private MCP server on Netlify that controls the ODDLINE YouTube channel:
upload (and schedule) videos, edit / delete videos, thumbnails, playlists,
comments and full YouTube Analytics.

Setup guide: see SETUP.md.

Endpoint: `https://<your-site>.netlify.app/mcp/<MCP_SECRET>`

## Tools
| Tool | What it does |
|---|---|
| `check_setup` | Confirms sign-in, connected channel, APIs enabled, missing permissions |
| `channel_info` | Channel name, id, subscriber / view / video counts |
| `upload_short` | Upload from an https link; `publishAt` schedules it |
| `start_upload` | One-time upload URL for a local MP4 (send with curl PUT) |
| `list_videos`, `video_status` | Browse uploads and their status / stats |
| `update_video` | Edit title / description / tags / privacy, schedule or cancel schedule |
| `list_scheduled` | Upcoming scheduled publishes |
| `delete_video` | Permanent delete (needs `confirm: true`) |
| `set_thumbnail` | Custom thumbnail from an https image link |
| `list_playlists`, `create_playlist`, `add_to_playlist` | Playlists |
| `analytics_report` | Any YouTube Analytics metrics / dimensions |
| `list_comments`, `reply_to_comment` | Comments |

## Setup

### 1. Google Cloud project
1. https://console.cloud.google.com -> New project (e.g. `oddline-youtube`).
2. APIs & Services -> Library -> enable **YouTube Data API v3** and **YouTube Analytics API**.
3. Google Auth Platform (OAuth consent screen) -> External -> fill app name + emails.
   Add the scopes listed in `get-token.mjs`. Add your Google account as a test user.
4. **Audience -> Publish app** (status "In production"). In "Testing", refresh tokens expire after 7 days.
   An unverified app is fine for your own account; you will click "Advanced -> Go to app (unsafe)" once.
5. Clients -> Create client -> **Desktop app**. Copy the client ID and secret.

### 2. Refresh token (on your computer)
```
node get-token.mjs CLIENT_ID CLIENT_SECRET
```
Open the link, sign in, **choose the ODDLINE channel**, tick every permission.
The script prints the three `YT_*` values.

### 3. Netlify
Site configuration -> Environment variables:
`YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`, `MCP_SECRET` (a long random string).
Redeploy, then call `check_setup`.

## Limits to know
- Uploads from an API project that has not passed YouTube's API compliance audit are locked to **private**.
  Scheduling and public uploads need the audit (YouTube API Services audit form).
  Until then: upload private, then publish from YouTube Studio.
- Default quota: 10,000 units/day; an upload costs ~100 units (search 100, most reads 1).
- Netlify sync functions time out (10 s default); `upload_short` suits short videos. For larger files use `start_upload`.


---

# Instagram + TikTok (v4)

## What was added
- **Auto cross-post**: `upload_short` (and `start_upload` when you pass `videoUrl`) also posts the video to Instagram (reel) and TikTok with the same title, description and tags (tags become hashtags), live or at the same scheduled time as YouTube. Set `crossPost: false` to skip. Private/unlisted uploads without a schedule are not cross-posted.
- **Own scheduler** for Instagram and TikTok (their APIs cannot schedule): posts wait in a queue (Netlify Blobs) and a function that runs every minute publishes them. YouTube still uses YouTube's own schedule.
- **Dashboard**: YouTube / Instagram / TikTok icons plus an **All** view.
- **One-click connect** for Instagram and TikTok from the dashboard (tokens are stored and refreshed automatically).

## New tools
| Tool | What it does |
|---|---|
| `ig_post` | Reel, photo, story or carousel; `publishAt` schedules it |
| `tt_post` | TikTok video (direct or draft to inbox); `publishAt` schedules it |
| `queue_list`, `queue_get`, `queue_cancel`, `queue_reschedule`, `queue_retry` | Manage scheduled Instagram / TikTok posts |
| `ig_account`, `ig_list_media`, `ig_media_insights`, `ig_account_insights` | Instagram stats |
| `ig_list_comments`, `ig_reply_comment`, `ig_hide_comment`, `ig_delete_comment` | Instagram comments |
| `tt_account`, `tt_creator_info`, `tt_list_videos` | TikTok stats and what you may post |
| `check_social_setup` | Health check for Instagram + TikTok |

## Netlify environment variables
Existing: `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`, `MCP_SECRET`.
New:
- `SITE_URL` = your site address, e.g. `https://oddline.netlify.app` (no trailing slash)
- `IG_APP_ID`, `IG_APP_SECRET` (Meta app, Instagram product)
- `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`
- optional `TIKTOK_DEFAULT_PRIVACY` (default `SELF_ONLY`; set `PUBLIC_TO_EVERYONE` after TikTok approves your app)
- optional `TIKTOK_PULL_FROM_URL=true` only if you verified your video domain in TikTok

## Redirect URIs to register
- Instagram (Meta app, Instagram > API setup with Instagram login > business login settings): `SITE_URL/api/connect/instagram/callback`
- TikTok (developer portal, Login Kit): `SITE_URL/api/connect/tiktok/callback`

## Limits to know
- Instagram: Business/Creator account, 100 API posts per 24 h, video must be a public direct link (MP4/MOV, H.264 + AAC). In development mode only accounts with a role on the Meta app can connect, which is fine for your own account. ...
- TikTok: until TikTok audits the app, posts can only be private (`SELF_ONLY`). TikTok exposes no comments API, so the dashboard shows none for it.
- Neither platform lets an API follow, DM or delete posts.
