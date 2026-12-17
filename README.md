# ODDLINE YouTube MCP server

A private MCP server on Netlify that controls the ODDLINE YouTube channel:
upload (and schedule) videos, edit / delete videos, thumbnails, playlists,
comments and full YouTube Analytics.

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
