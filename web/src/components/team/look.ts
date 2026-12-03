/**
 * The "Team workspace" artboard's colours, as variables set once on the team page: night takes the
 * artboard's values as drawn, day maps each onto the app's own tokens.
 */
export const teamLook = [
	"[--tp-page:#000] [--tp-ring:#ffffff0f] [--tp-line:#ffffff12] [--tp-hair:#ffffff1f] [--tp-field:#ffffff05] [--tp-field-ring:#ffffff14]",
	"[--tp-ink:#fff] [--tp-head:#f2f2f2] [--tp-tab:#7c7c82] [--tp-tab-on:#ededed] [--tp-cnt:#6e6e73] [--tp-th:#5c5c61] [--tp-acc:#a1a1a6] [--tp-btn:#d4d4d8] [--tp-hov:#ffffff0a]",
	"[--tp-live:#c7c7cc] [--tp-task:#8a8a8f] [--tp-task-live:#ededed] [--tp-seg:#ffffff14] [--tp-gold:#d98e62] [--tp-scene-ink:#fff] [--tp-scene-soft:#c7c7cc]",
	"[--tp-face:linear-gradient(180deg,#3a3a40,#1c1c1f)] [--tp-face-ink:#fff] [--tp-pri:linear-gradient(180deg,#fff,#e4e4e7)] [--tp-pri-ink:#000] [--tp-pri-top:#fff] [--tp-sm-pri:#ededed]",
	"[.light_&]:[--tp-page:var(--background)] [.light_&]:[--tp-ring:var(--hair)] [.light_&]:[--tp-line:var(--hair)] [.light_&]:[--tp-hair:var(--hairline)] [.light_&]:[--tp-field:transparent] [.light_&]:[--tp-field-ring:var(--hairline)]",
	"[.light_&]:[--tp-ink:var(--text)] [.light_&]:[--tp-head:var(--text)] [.light_&]:[--tp-tab:var(--text-muted)] [.light_&]:[--tp-tab-on:var(--text)] [.light_&]:[--tp-cnt:var(--text-faint)] [.light_&]:[--tp-th:var(--text-faint)] [.light_&]:[--tp-acc:var(--text-dim)] [.light_&]:[--tp-btn:var(--text-soft)] [.light_&]:[--tp-hov:var(--state-hover)]",
	"[.light_&]:[--tp-live:var(--text-soft)] [.light_&]:[--tp-task:var(--text-muted)] [.light_&]:[--tp-task-live:var(--text)] [.light_&]:[--tp-seg:var(--state-selected)] [.light_&]:[--tp-gold:var(--gold-text)]",
	"[.light_&]:[--tp-face:var(--selected)] [.light_&]:[--tp-face-ink:var(--text)] [.light_&]:[--tp-pri:var(--primary)] [.light_&]:[--tp-pri-ink:var(--primary-foreground)] [.light_&]:[--tp-pri-top:transparent] [.light_&]:[--tp-sm-pri:var(--primary)]",
].join(" ");

/** The side gutters: the artboard's 44px, 16px on a phone. */
export const gutter = "px-4 @min-[800px]:px-11";

/** `.btn.sm`: a quiet hairline button. */
export const smButton =
	"inline-flex h-8 flex-none cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] border-0 bg-transparent px-3 font-medium text-[12.5px] text-[var(--tp-btn)] no-underline shadow-[inset_0_0_0_0.5px_var(--tp-hair)] outline-none transition-[background-color,color] duration-150 hover:bg-[var(--tp-hov)] hover:text-[var(--tp-ink)] focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

/** `.btn.sm.primary`: the one white button of a row. */
export const smPrimary =
	"inline-flex h-8 flex-none cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] border-0 bg-[var(--tp-sm-pri)] px-3 font-medium text-[12.5px] text-[var(--tp-pri-ink)] no-underline outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/** `.lk`: a quiet text action in a block's head. */
export const quietLink =
	"inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-medium text-[13px] text-[var(--tp-acc)] no-underline outline-none transition-[color] duration-150 hover:text-[var(--tp-ink)] focus-visible:text-[var(--tp-ink)]";

/** A row's hairline above it (`box-shadow: 0 -0.5px 0`), none on the first. */
export const rowLine = "shadow-[0_-0.5px_0_var(--tp-ring)] first:shadow-none";

/** A block's plain line of text: an empty state, a reason, a note. */
export const plain = "m-0 text-[13px] text-[var(--tp-task)]";
