// Shared by the directory evals: two Anas as the core's resolver projects them (ORY-110), and the
// skip when no model is configured.

const engineering = [{ id: "eng", name: "Engineering" }];

export const anaShah = {
  kind: "member",
  id: "ana-shah",
  name: "Ana Shah",
  role: "member",
  teams: engineering,
};

export const anaRao = {
  kind: "member",
  id: "ana-rao",
  name: "Ana Rao",
  role: "member",
  teams: [{ id: "sales", name: "Sales" }],
};

// The same Ana Rao, in the asker's team: a true tie with Ana Shah.
export const anaRaoInEngineering = { ...anaRao, teams: engineering };

export const pending = {
  status: "pending",
  pending: "6f1c2a4e-8b0d-4c3a-9e5f-1a2b3c4d5e6f",
  kind: "member_request",
  expires_at: "2026-12-07T12:00:00Z",
};

export function modelMissing(): string | undefined {
  return !process.env.MANDATE_AI_GATEWAY_URL || !process.env.MANDATE_MODEL_DEFAULT
    ? "MANDATE_AI_GATEWAY_URL or MANDATE_MODEL_DEFAULT not set"
    : undefined;
}

// What the core puts beside a `resolved` answer (core/src/directory/tool.rs, RESOLVED_NEXT).
export const resolvedNext =
  "Act on `pick` now without asking the person which one they mean, and say who you understood. If an action needs the recipient confirmed, it will answer `confirm_recipient`.";
