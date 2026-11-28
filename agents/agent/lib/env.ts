// Startup check: eve reads its config lazily, so a bad deploy would only fail on the first request.
// Run before the server (Dockerfile CMD): `node agent/lib/env.ts` exits non-zero on any problem.
import { loadPublicKey } from "#lib/assertion.ts";
import { posthogConfig } from "#lib/posthog.ts";

const URLS = ["MANDATE_AI_GATEWAY_URL", "MANDATE_CORE_MCP_URL"];
const REQUIRED = ["MANDATE_AI_GATEWAY_KEY", "MANDATE_MODEL_DEFAULT"];
// Channels (the registry hook, Slack, Twilio): both or neither. Infra sets them only with
// channels_enabled; without them the hook and the channels are inert (lib/core.ts channelsOn).
const CHANNELS = ["MANDATE_CORE_PRIVATE_URL", "MANDATE_CHANNEL_PROXY_KEY"];
// eve holds no provider secret: the core verifies providers and its proxy holds their tokens.
const FORBIDDEN = [
  "SLACK_BOT_TOKEN",
  "SLACK_SIGNING_SECRET",
  "TWILIO_AUTH_TOKEN",
  "MANDATE_TWILIO_AUTH_TOKEN",
  // Test-only direct model key (lib/model.ts testModel): a deployed eve refuses to start with it.
  "MANDATE_TEST_ANTHROPIC_API_KEY",
];
// WhatsApp and SMS: all of these or none (Twilio stays off until the environment wires it).
const TWILIO = [
  "MANDATE_TWILIO_ACCOUNT_SID",
  "MANDATE_TWILIO_RESIGN_KEY",
  "MANDATE_WHATSAPP_FROM",
  "MANDATE_EVE_TWILIO_WEBHOOK_URL",
];

/** One message per missing, invalid or forbidden variable; names only, never a value. */
export function envProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  for (const name of FORBIDDEN) if (env[name]) problems.push(`${name} must not be set`);
  for (const name of URLS) {
    if (!env[name]) problems.push(`${name} is not set`);
    else if (!URL.canParse(env[name])) problems.push(`${name} is not a valid URL`);
  }
  for (const name of REQUIRED) if (!env[name]) problems.push(`${name} is not set`);
  if ([...CHANNELS, ...TWILIO].some((name) => env[name])) {
    for (const name of CHANNELS) if (!env[name]) problems.push(`${name} is not set`);
    const core = env.MANDATE_CORE_PRIVATE_URL;
    if (core && !URL.canParse(core)) problems.push("MANDATE_CORE_PRIVATE_URL is not a valid URL");
  }
  if (TWILIO.some((name) => env[name])) {
    for (const name of TWILIO) if (!env[name]) problems.push(`${name} is not set`);
    const from = env.MANDATE_WHATSAPP_FROM;
    if (from && !/^whatsapp:\+[1-9]\d{6,14}$/.test(from)) {
      problems.push("MANDATE_WHATSAPP_FROM is not whatsapp:<E.164 number>");
    }
    const hook = env.MANDATE_EVE_TWILIO_WEBHOOK_URL;
    if (hook && !URL.canParse(hook))
      problems.push("MANDATE_EVE_TWILIO_WEBHOOK_URL is not a valid URL");
  }
  // Optional (tracing is off without it), but a typo should not silently drop every span.
  const otlp = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (otlp && !(URL.canParse(otlp) && /^https?:$/.test(new URL(otlp).protocol))) {
    problems.push("OTEL_EXPORTER_OTLP_ENDPOINT is not an http(s) URL");
  }
  // Optional too: with a key, a bad host would silently drop every error and model call.
  if (env.POSTHOG_API_KEY && posthogConfig(env) === null) {
    problems.push("POSTHOG_HOST is not an https URL");
  }
  if (!env.MANDATE_ASSERTION_PUBLIC_KEY) problems.push("MANDATE_ASSERTION_PUBLIC_KEY is not set");
  else {
    try {
      loadPublicKey(env.MANDATE_ASSERTION_PUBLIC_KEY);
    } catch {
      // The error text may echo the value (a path) or key bytes, so it is not passed on.
      problems.push("MANDATE_ASSERTION_PUBLIC_KEY is not an Ed25519 PEM public key");
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = envProblems(process.env);
  for (const p of problems) console.error(`eve config: ${p}`);
  if (problems.length > 0) process.exit(1);
}
