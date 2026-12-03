/**
 * The characters an agent may be drawn as: the folders of `assets/agent-avatars` (mandate#179),
 * in the core's order (`AVATARS` in core/src/api/agents.rs). Keep the two lists the same.
 */
export const AVATARS = [
	"sleepy-moon",
	"star-kid",
	"moon-mech",
	"planet-pal",
	"astro-kitty",
	"comet-kid",
	"lunar-owl",
	"star-jelly",
	"moon-bunny",
	"night-lantern",
	"nebula-ghost",
	"star-whale",
	"rocket",
	"moon-fox",
	"cosmic-bee",
	"moon-frog",
	"ufo-pal",
	"stargazer-penguin",
	"cloud-moon",
	"astro-duck",
	"meteor-rock",
	"star-dino",
	"eclipse",
	"star-sprout",
	"comet-snail",
	"satellite",
	"moon-mochi",
	"night-bear",
	"star-octopus",
	"moon-moth",
] as const;
export type AvatarId = (typeof AVATARS)[number];

/** How an agent looks right now: idle floats, working plays its move, done is idle plus a check. */
export type AvatarState = "idle" | "working" | "done" | "sleeping";

/** The artboard's words for each state; a paused bot sleeps. */
export const avatarStateLabel: Record<AvatarState, string> = {
	idle: "Idle",
	working: "Working",
	done: "Done",
	sleeping: "Paused",
};

/** The shortlist an agent nobody picked for is drawn from (the canvas samples, ORY-234). */
const DEFAULTS: AvatarId[] = [
	"planet-pal",
	"stargazer-penguin",
	"lunar-owl",
	"cosmic-bee",
	"moon-fox",
];

/** The agent's picked character, else one of `DEFAULTS` chosen by its id, the same every time. */
export function avatarFor(agent: {
	id: string;
	avatar?: string | null;
}): AvatarId {
	const picked = AVATARS.find((a) => a === agent.avatar);
	if (picked) return picked;
	let h = 0;
	for (const c of agent.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return DEFAULTS[h % DEFAULTS.length];
}
