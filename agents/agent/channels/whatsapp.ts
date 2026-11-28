// WhatsApp (and, through sms.ts, SMS) behind the core (docs/channels.md §12): the core verifies
// Twilio, maps the phone to a member and forwards with its assertion and a re-signature; eve's
// replies go out through the core's proxy, which alone holds Twilio's auth token.

import { twilioChannel } from "eve/channels/twilio";
import { channelProxyBase, withProxyKey, wrapChannel } from "#lib/forward.ts";

export type PhoneKind = "whatsapp" | "sms";

/** Where the core's Twilio proxy is mounted on its private origin. */
export const TWILIO_PROXY_PATH = "/private/v1/channels/twilio/api";

/**
 * eve's Twilio client resolves its absolute API paths (`/2010-04-01/...`) against the base's
 * origin, which drops the base's own path: this puts them back under the proxy's prefix.
 */
export function underProxy(base: typeof fetch, core: string): typeof fetch {
  const origin = new URL(core).origin;
  const prefix = `${new URL(core).pathname.replace(/\/+$/, "")}${TWILIO_PROXY_PATH}/`;
  return (input, init) => {
    const url = URL.parse(input instanceof Request ? input.url : String(input));
    if (!url || url.origin !== origin || url.pathname.startsWith(prefix)) return base(input, init);
    url.pathname = `${prefix}${url.pathname.replace(/^\/+/, "")}`;
    return base(input instanceof Request ? new Request(url, input) : url, init);
  };
}

// Read when a call needs it, so `eve build` evaluates this file without the runtime environment.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** eve's Twilio channel for one kind of the environment's shared number, behind the core. */
export function phoneChannel(kind: PhoneKind) {
  const core = channelProxyBase();
  const whatsappFrom = process.env.MANDATE_WHATSAPP_FROM;
  return wrapChannel(
    twilioChannel({
      // The wrapper refuses anything without the core's forward token before this runs.
      allowFrom: "*",
      credentials: {
        accountSid: () => required("MANDATE_TWILIO_ACCOUNT_SID"),
        // The core's re-signing key, not Twilio's auth token: eve never holds that.
        authToken: () => required("MANDATE_TWILIO_RESIGN_KEY"),
      },
      // The core re-signs over this one URL for both kinds; the forward token binds the rest.
      webhookUrl: () => required("MANDATE_EVE_TWILIO_WEBHOOK_URL"),
      route: `/eve/v1/${kind}`,
      messaging: {
        from: kind === "whatsapp" ? whatsappFrom : whatsappFrom?.replace(/^whatsapp:/, ""),
      },
      api: {
        apiBaseUrl: `${core}${TWILIO_PROXY_PATH}`,
        fetch: withProxyKey(underProxy(fetch, core)),
      },
      // Another person's message waits and runs as its own turn; never "retain" (§4).
      turnPolicy: { mode: "steer", principal: "match" },
      // Calls are never forwarded; refuse one that somehow arrives.
      onVoice: () => null,
      // No numbered options by text: the core renders every approval and settles every decision.
      events: { "interaction.opened": async () => {} },
    }),
    kind,
  );
}

export default phoneChannel("whatsapp");
