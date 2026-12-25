import { env, requireEnv } from "../../src/env.ts";
import { fetchJson } from "../../src/http.ts";
import type { Integration } from "../../src/types.ts";

interface PostResponse {
  ok: boolean;
  error?: string;
  channel?: string;
  ts?: string;
}

/** Agents write this text. Drop `<!channel>`-style pings so a hijacked one cannot page everybody. */
export function noBroadcast(text: string): string {
  return text.replace(/<!(channel|here|everyone|subteam)[^>]*>/gi, "@$1");
}

/** The default channel, or one listed in settings.slack.allowed_channels. */
function channelFor(wanted: unknown, allowed: unknown): string {
  const fallback = env("SLACK_CHANNEL") ?? "";
  if (wanted === undefined || wanted === null || wanted === "" || wanted === fallback) return fallback;
  if (Array.isArray(allowed) && allowed.includes(wanted)) return String(wanted);
  throw new Error(`slack: channel ${String(wanted)} is not in settings.slack.allowed_channels`);
}

const integration: Integration = {
  actions: {
    /** { text, channel?, thread_ts? }. Returns { channel, ts } for threading. */
    async post(input, settings) {
      const res = await fetchJson<PostResponse>("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${requireEnv("SLACK_BOT_TOKEN")}` },
        body: JSON.stringify({
          channel: channelFor(input.channel, settings.allowed_channels),
          text: noBroadcast(String(input.text ?? "")),
          thread_ts: input.thread_ts,
          unfurl_links: false,
          unfurl_media: false,
        }),
      });
      if (!res.ok) throw new Error(`slack: ${res.error ?? "unknown error"}`);
      return { channel: res.channel, ts: res.ts };
    },
  },
};

export default integration;
