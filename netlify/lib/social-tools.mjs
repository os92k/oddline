// MCP tools for Instagram, TikTok and the shared scheduling queue.
import { z } from "zod";
import * as IG from "./instagram.mjs";
import * as TT from "./tiktok.mjs";
import { createPost, getPost, listPosts, cancelPost, reschedule, updatePost, dispatch, feedBuffer, viaBuffer } from "./queue.mjs";
import { loadAuth } from "./auth-store.mjs";
import { bufferEnabled, bufferIds, bufferMax } from "./buffer.mjs";

const json = (v) => JSON.stringify(v, null, 2);
const when = z
  .string()
  .datetime({ offset: true })
  .optional()
  .describe("Schedule: ISO 8601 time with offset, e.g. 2026-12-20T18:00:00+03:00. Leave out to publish right now.");

function checkTime(publishAt) {
  if (publishAt && new Date(publishAt).getTime() < Date.now() + 30_000) throw new Error("publishAt must be at least a minute in the future");
}

async function queueIt(origin, spec) {
  checkTime(spec.publishAt);
  const post = await createPost(spec);
  if (viaBuffer(post)) {
    // Goes to Buffer right away if Buffer has room; otherwise it waits in "Up next".
    try { await feedBuffer(origin); } catch (e) { console.error("buffer feed failed:", e.message); }
  } else if (!spec.publishAt) await dispatch(post.id, origin);
  return post;
}

const brief = (p) => ({
  id: p.id, platform: p.platform, kind: p.kind, status: p.status, publishAt: p.publishAt,
  caption: (p.payload?.caption || "").slice(0, 80), error: p.error, result: p.result,
});

export function registerSocialTools(server, wrap, origin) {
  // ---------- shared queue ----------
  server.registerTool(
    "queue_list",
    {
      description:
        "List Instagram / TikTok posts in the scheduling queue (scheduled, processing, published, failed, canceled), soonest first. " +
        "YouTube schedules live inside YouTube: use list_scheduled for those.",
      inputSchema: {
        platform: z.enum(["instagram", "tiktok"]).optional(),
        status: z.enum(["scheduled", "processing", "in_buffer", "published", "failed", "canceled"]).optional(),
      },
    },
    wrap(async (a) => json((await listPosts(a)).map(brief))),
  );
  server.registerTool(
    "queue_get",
    { description: "Full details and current status of one queued post (also use this to follow a post you just sent).", inputSchema: { id: z.string() } },
    wrap(async ({ id }) => {
      const p = await getPost(id);
      if (!p) throw new Error("No queued post with that id");
      return json(p);
    }),
  );
  server.registerTool(
    "queue_cancel",
    { description: "Cancel a scheduled post so it never goes out.", inputSchema: { id: z.string() } },
    wrap(async ({ id }) => `Canceled ${(await cancelPost(id)).id}`),
  );
  server.registerTool(
    "queue_reschedule",
    { description: "Move a scheduled (or failed / canceled) post to a new time.", inputSchema: { id: z.string(), publishAt: z.string().datetime({ offset: true }) } },
    wrap(async ({ id, publishAt }) => {
      checkTime(publishAt);
      const p = await reschedule(id, publishAt);
      return `Rescheduled ${p.id} for ${p.publishAt}`;
    }),
  );
  server.registerTool(
    "queue_retry",
    { description: "Try a failed post again right now.", inputSchema: { id: z.string() } },
    wrap(async ({ id }) => {
      const p = await getPost(id);
      if (!p) throw new Error("No queued post with that id");
      if (p.status !== "failed") throw new Error(`Only failed posts can be retried (this one is ${p.status})`);
      await updatePost(id, { status: "scheduled", publishAt: null, error: null, state: {}, attempts: 0 });
      await dispatch(id, origin);
      return `Retrying ${id}. Check queue_get in a minute.`;
    }),
  );

  server.registerTool(
    "buffer_feed_now",
    {
      description:
        "TikTok via Buffer: check Buffer now instead of waiting for the next scheduled check (every 2 hours by default). Marks posts Buffer published, and tops Buffer's queue back up " +
        "(max BUFFER_MAX_QUEUED, default 10) from the ODDLINE TikTok queue. Uses one Buffer API request.",
      inputSchema: {},
    },
    wrap(async () => feedBuffer(origin)),
  );

  // ---------- setup ----------
  server.registerTool(
    "check_social_setup",
    { description: "Health check for Instagram and TikTok: is each connected, which account, and what is missing.", inputSchema: {} },
    wrap(async () => {
      const out = { siteUrl: process.env.SITE_URL || process.env.URL || "(not set: add SITE_URL in Netlify)" };
      try {
        if (!(await IG.igConfigured())) out.instagram = "not connected (open the dashboard, Instagram icon, Connect)";
        else { const a = await IG.igAccount(); out.instagram = `ok: @${a.username} (${a.account_type}), ${a.followers_count} followers`; }
      } catch (e) { out.instagram = e.message; }
      try {
        if (!(await TT.ttConfigured())) out.tiktok = "not connected (open the dashboard, TikTok icon, Connect)";
        else {
          const a = await TT.ttAccount();
          const t = await loadAuth("tiktok");
          out.tiktok = `ok: ${a.display_name}${a.username ? " (@" + a.username + ")" : ""}`;
          out.tiktokScopes = t.scope;
          try { out.tiktokPrivacyOptions = (await TT.ttCreatorInfo()).privacy_level_options; } catch (e) { out.tiktokCreatorInfo = e.message; }
        }
      } catch (e) { out.tiktok = e.message; }
      if (!bufferEnabled()) out.buffer = "off: TikTok posts use the TikTok API directly (set BUFFER_API_KEY to post through Buffer)";
      else {
        try { const b = await bufferIds(); out.buffer = `ok: TikTok posts go through Buffer${b.name ? " (" + b.name + ")" : ""}, max ${bufferMax()} queued there`; }
        catch (e) { out.buffer = e.message; }
      }
      return json(out);
    }),
  );

  // ---------- Instagram ----------
  server.registerTool(
    "ig_post",
    {
      description:
        "Post to Instagram: a reel, photo, story or carousel. Media must be a direct public https link (MP4/MOV H.264+AAC for video, JPEG for photos). " +
        "Instagram has no native scheduling, so publishAt puts it in the ODDLINE queue and it is published automatically at that time (within about a minute). " +
        "Without publishAt it posts now. Returns a queue id: follow it with queue_get. Confirm caption and time with the user first.",
      inputSchema: {
        kind: z.enum(["reel", "image", "story", "carousel"]).default("reel"),
        mediaUrl: z.string().url().optional().describe("Video (reel/story) or photo (image/story) link. Not used for carousel."),
        mediaType: z.enum(["video", "image"]).optional().describe("Stories only: what mediaUrl is. Default video."),
        items: z.array(z.object({ type: z.enum(["image", "video"]), url: z.string().url() })).min(2).max(10).optional().describe("Carousel slides"),
        caption: z.string().max(2200).default(""),
        shareToFeed: z.boolean().default(true).describe("Reels: also show on the profile grid"),
        coverUrl: z.string().url().optional().describe("Reels: custom cover image link"),
        thumbOffsetMs: z.number().int().min(0).optional().describe("Reels: cover frame position in ms"),
        altText: z.string().max(1000).optional().describe("Photos: accessibility text"),
        publishAt: when,
      },
    },
    wrap(async (a) => {
      if (a.kind === "carousel" ? !a.items : !a.mediaUrl) throw new Error(a.kind === "carousel" ? "Carousel needs items (2 to 10)" : "mediaUrl is required");
      if (!a.mediaUrl?.startsWith("https://") && a.kind !== "carousel") throw new Error("mediaUrl must use https");
      const { publishAt, kind, ...payload } = a;
      const p = await queueIt(origin, { platform: "instagram", kind, publishAt, payload });
      return publishAt ? `Scheduled Instagram ${kind} for ${p.publishAt}. Queue id: ${p.id}` : `Publishing Instagram ${kind} now. Queue id: ${p.id} (check with queue_get)`;
    }),
  );
  server.registerTool("ig_account", { description: "Instagram profile: handle, followers, following, post count.", inputSchema: {} }, wrap(async () => json(await IG.igAccount())));
  server.registerTool(
    "ig_list_media",
    { description: "List recent Instagram posts with likes and comment counts. Use `after` from the previous result for more.", inputSchema: { limit: z.number().int().min(1).max(50).default(20), after: z.string().optional() } },
    wrap(async (a) => { const d = await IG.igMedia(a); return json({ after: d.paging?.cursors?.after || null, media: d.data }); }),
  );
  server.registerTool(
    "ig_media_insights",
    { description: "Insights for one post: views, reach, likes, comments, shares, saves, total interactions.", inputSchema: { mediaId: z.string() } },
    wrap(async ({ mediaId }) => json(await IG.igMediaInsights(mediaId))),
  );
  server.registerTool(
    "ig_account_insights",
    {
      description:
        "Account-level Instagram insights. metrics is comma-separated, e.g. views,reach,accounts_engaged,total_interactions,likes,comments,shares,saves,profile_links_taps,follows_and_unfollows. " +
        "Use breakdown for audience splits, e.g. media_product_type or follow_type. since/until are YYYY-MM-DD or unix seconds (max 30 days apart).",
      inputSchema: {
        metrics: z.string().default("views,reach,accounts_engaged,total_interactions"),
        period: z.enum(["day", "lifetime"]).default("day"),
        since: z.string().optional(),
        until: z.string().optional(),
        breakdown: z.string().optional(),
        metricType: z.enum(["total_value", "time_series"]).default("total_value"),
      },
    },
    wrap(async (a) => json(await IG.igAccountInsights(a))),
  );
  server.registerTool(
    "ig_list_comments",
    { description: "Comments on one Instagram post, with replies.", inputSchema: { mediaId: z.string(), limit: z.number().int().min(1).max(100).default(25) } },
    wrap(async ({ mediaId, limit }) => json((await IG.igComments(mediaId, limit)).data)),
  );
  server.registerTool(
    "ig_reply_comment",
    { description: "Reply to an Instagram comment as the account. Show the user the reply text and get approval first.", inputSchema: { commentId: z.string(), message: z.string().min(1).max(2200) } },
    wrap(async (a) => `Reply posted (id: ${(await IG.igReply(a.commentId, a.message)).id})`),
  );
  server.registerTool(
    "ig_hide_comment",
    { description: "Hide (or unhide) an Instagram comment.", inputSchema: { commentId: z.string(), hide: z.boolean().default(true) } },
    wrap(async (a) => { await IG.igHide(a.commentId, a.hide); return `${a.hide ? "Hidden" : "Unhidden"} ${a.commentId}`; }),
  );
  server.registerTool(
    "ig_delete_comment",
    { description: "Permanently delete a comment on one of your posts. Ask the user to confirm first.", inputSchema: { commentId: z.string(), confirm: z.boolean() } },
    wrap(async (a) => { if (a.confirm !== true) throw new Error("Set confirm to true. This cannot be undone."); await IG.igDeleteComment(a.commentId); return `Deleted comment ${a.commentId}`; }),
  );

  // ---------- TikTok ----------
  server.registerTool(
    "tt_post",
    {
      description:
        "Post a video to TikTok from a direct public https link (MP4 recommended, up to 250 MB). TikTok has no native scheduling, so publishAt puts it in the ODDLINE queue and it is published automatically at that time (within about a minute). " +
        "Without publishAt it posts now. Returns a queue id: follow it with queue_get. " +
        "When Buffer is set up (check_social_setup shows buffer ok), direct posts go through Buffer instead: they wait in the ODDLINE queue, Buffer holds at most 10, " +
        "and they publish publicly at publishAt (or about 5 minutes after Buffer has room). privacy/duet/stitch settings then follow Buffer's TikTok defaults. " +
        "Without Buffer: until TikTok approves the app (audit), only privacy SELF_ONLY (private) works. mode=draft always uses the TikTok API and sends it to the TikTok app inbox. Confirm caption and time with the user first.",
      inputSchema: {
        videoUrl: z.string().url(),
        caption: z.string().max(2200).default("").describe("Caption with hashtags"),
        mode: z.enum(["direct", "draft"]).default("direct"),
        privacy: z.enum(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]).default("SELF_ONLY"),
        disableComment: z.boolean().default(false),
        disableDuet: z.boolean().default(false),
        disableStitch: z.boolean().default(false),
        coverTimestampMs: z.number().int().min(0).optional(),
        aiGenerated: z.boolean().default(false).describe("Label as AI-generated content"),
        brandedContent: z.boolean().default(false).describe("Paid partnership"),
        publishAt: when,
      },
    },
    wrap(async (a) => {
      if (!a.videoUrl.startsWith("https://")) throw new Error("videoUrl must use https");
      const { publishAt, videoUrl, ...rest } = a;
      const via = bufferEnabled() && a.mode !== "draft" ? "buffer" : "tiktok";
      const p = await queueIt(origin, { platform: "tiktok", kind: "video", publishAt, payload: { ...rest, mediaUrl: videoUrl, via } });
      if (via === "buffer") return `Queued for TikTok via Buffer${publishAt ? " at " + p.publishAt : " (as soon as possible)"}. Queue id: ${p.id}. Status ${(await getPost(p.id))?.status}: "in_buffer" or "processing" means it was handed to Buffer; "scheduled" means it waits until Buffer has room.`;
      return publishAt ? `Scheduled TikTok video for ${p.publishAt}. Queue id: ${p.id}` : `Publishing TikTok video now. Queue id: ${p.id} (check with queue_get)`;
    }),
  );
  server.registerTool("tt_account", { description: "TikTok profile: name, followers, following, likes, video count.", inputSchema: {} }, wrap(async () => json(await TT.ttAccount())));
  server.registerTool(
    "tt_creator_info",
    { description: "What this TikTok account is allowed to post right now: privacy options, max duration, comment / duet / stitch settings.", inputSchema: {} },
    wrap(async () => json(await TT.ttCreatorInfo())),
  );
  server.registerTool(
    "tt_list_videos",
    { description: "List recent TikTok videos with views, likes, comments, shares. Use cursor from the previous result for more.", inputSchema: { maxCount: z.number().int().min(1).max(20).default(20), cursor: z.number().int().optional() } },
    wrap(async (a) => {
      const d = await TT.ttVideos(a);
      return json({ hasMore: d.has_more, cursor: d.cursor, videos: d.videos });
    }),
  );
}

// ---------- automatic cross-posting from YouTube uploads ----------

// YouTube title + description + tags -> one caption (Instagram and TikTok both allow 2200 characters).
export function buildCaption({ title, description, tags }) {
  const hashtags = (tags || []).map((t) => "#" + String(t).replace(/[^\p{L}\p{N}_]+/gu, "")).filter((t) => t.length > 1).slice(0, 30);
  const parts = [title, description?.trim(), hashtags.join(" ")].filter(Boolean);
  return parts.join("\n\n").slice(0, 2200);
}

// Queue the same video on Instagram (reel) and TikTok, live or at the same scheduled time as YouTube.
// Never throws: a problem on one platform must not undo a successful YouTube upload.
export async function crossPost(origin, a) {
  const targets = a.crossPostTo?.length ? a.crossPostTo : ["instagram", "tiktok"];
  if (a.crossPost === false) return "";
  if (!a.videoUrl) return "\nCross-post skipped: no public video link was given. Send the same video with ig_post / tt_post, or pass videoUrl.";
  if (!a.publishAt && a.privacy !== "public") return `\nCross-post skipped: the YouTube video is ${a.privacy}, so it was not sent to ${targets.join(" / ")}.`;
  const caption = buildCaption(a);
  const lines = [];
  for (const platform of targets) {
    try {
      if (platform === "instagram") {
        if (!(await IG.igConfigured())) throw new Error("Instagram is not connected");
        const p = await queueIt(origin, { platform, kind: "reel", publishAt: a.publishAt, payload: { mediaUrl: a.videoUrl, caption, shareToFeed: true } });
        lines.push(`Instagram reel ${a.publishAt ? "scheduled for " + p.publishAt : "publishing now"} (queue id ${p.id})`);
      } else {
        if (bufferEnabled()) {
          const p = await queueIt(origin, {
            platform, kind: "video", publishAt: a.publishAt,
            payload: { mediaUrl: a.videoUrl, caption, mode: "direct", via: "buffer", aiGenerated: !!a.aiGenerated },
          });
          lines.push(`TikTok video queued via Buffer${a.publishAt ? " for " + p.publishAt : " (as soon as possible)"} (queue id ${p.id})`);
          continue;
        }
        if (!(await TT.ttConfigured())) throw new Error("TikTok is not connected");
        const privacy = process.env.TIKTOK_DEFAULT_PRIVACY || "SELF_ONLY";
        const p = await queueIt(origin, {
          platform, kind: "video", publishAt: a.publishAt,
          payload: { mediaUrl: a.videoUrl, caption, mode: "direct", privacy, aiGenerated: !!a.aiGenerated },
        });
        lines.push(`TikTok video ${a.publishAt ? "scheduled for " + p.publishAt : "publishing now"} as ${privacy} (queue id ${p.id})`);
      }
    } catch (e) {
      lines.push(`${platform} skipped: ${e.message}`);
    }
  }
  return "\nCross-posted with the same caption and tags:\n- " + lines.join("\n- ");
}

export const crossPostFields = {
  crossPost: z.boolean().default(true).describe("Also post this video to Instagram (reel) and TikTok with the same caption, tags and schedule. Set false to post on YouTube only."),
  crossPostTo: z.array(z.enum(["instagram", "tiktok"])).optional().describe("Limit cross-posting to these platforms. Default: both."),
};
