import { cn } from "cn";
import { useEffect, useId, useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import type { AgentStatus } from "#/lib/agent-profile.ts";
import type { AvatarId, AvatarState } from "#/lib/avatars.ts";
import type { RunState } from "#/lib/run-state.ts";

// One file per character: its idle, working and sleeping files differ only in the root class, which
// the component sets. Loaded on demand, so the 30 drawings stay out of the main chunk.
const files = import.meta.glob<string>("../../assets/agent-avatars/*.svg", {
	query: "?raw",
	import: "default",
});

/** A character's drawing, split so the page can scope its CSS and number its ids per instance. */
type Art = { css: string; body: string; ids: string[] };

const loaded = new Map<AvatarId, Art>();

/** A character's name as people read it: "moon-fox" is "Moon Fox", "ufo-pal" is "UFO Pal". */
export function avatarName(id: AvatarId): string {
	return id
		.split("-")
		.map((w) => (w === "ufo" ? "UFO" : w[0].toUpperCase() + w.slice(1)))
		.join(" ");
}

/** What a character shows for an agent's status (lib/agent-profile.ts) or a chat's run state. */
export function agentAvatarState(status: AgentStatus | RunState): AvatarState {
	switch (status) {
		case "running":
			return "working";
		case "done":
			return "done";
		case "paused":
		case "disabled":
			return "sleeping";
		default:
			return "idle";
	}
}

const STATE_CLASS = /^\.(idle|working|sleeping)\b/;

/**
 * A character's stylesheet with every selector under `.scope` and every keyframe named `aa-…`, so
 * one character's rules (its own working move) and names never reach another drawing or the app.
 */
export function scopeCss(css: string, scope: string): string {
	let out = "";
	let i = 0;
	for (;;) {
		const open = css.indexOf("{", i);
		if (open < 0) return out;
		let depth = 1;
		let end = open + 1;
		for (; depth > 0 && end < css.length; end++) {
			if (css[end] === "{") depth++;
			else if (css[end] === "}") depth--;
		}
		const prelude = css.slice(i, open).trim();
		const body = css.slice(open + 1, end - 1);
		if (prelude.startsWith("@keyframes"))
			out += `@keyframes aa-${prelude.slice(10).trim()}{${body}}`;
		else if (prelude.startsWith("@"))
			out += `${prelude}{${scopeCss(body, scope)}}`;
		else
			out += `${prelude
				.split(",")
				.map((s) => s.trim())
				// a state class sits on the root <svg>, the rest inside it
				.map((s) => (STATE_CLASS.test(s) ? `.${scope}${s}` : `.${scope} ${s}`))
				.join(
					",",
				)}{${body.replace(/\banimation:(?!none)([\w-]+)/g, "animation:aa-$1")}}`;
		i = end;
	}
}

/** Splits a raw SVG file into its scoped CSS and the markup inside its root element. */
export function parseArt(svg: string, scope: string): Art {
	const css = svg.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
	const body = svg
		.replace(/^[\s\S]*?<svg[^>]*>/, "")
		.replace(/<\/svg>\s*$/, "")
		.replace(/<style>[\s\S]*?<\/style>/, "")
		// a sleeping drawing's "z z" is text: hidden even where a reader ignores the svg's aria-hidden
		.replaceAll("<text ", '<text aria-hidden="true" ');
	const ids = [...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
	return { css: scopeCss(css, scope), body, ids };
}

/** The markup with each id (and every reference to it) prefixed, so two drawings never share one. */
function numbered(art: Art, prefix: string): string {
	let body = art.body;
	for (const id of art.ids) {
		body = body
			.replaceAll(`id="${id}"`, `id="${prefix}-${id}"`)
			.replaceAll(`href="#${id}"`, `href="#${prefix}-${id}"`)
			.replaceAll(`url(#${id})`, `url(#${prefix}-${id})`);
	}
	return body;
}

const scopeOf = (character: AvatarId) => `aa-${character}`;

async function load(character: AvatarId): Promise<void> {
	const file = files[`../../assets/agent-avatars/${character}.svg`];
	if (!file || loaded.has(character)) return;
	loaded.set(character, parseArt(await file(), scopeOf(character)));
}

function useArt(character: AvatarId): Art | undefined {
	const [, rerender] = useState(0);
	const art = loaded.get(character);
	useEffect(() => {
		if (art) return;
		let live = true;
		load(character).then(
			() => live && rerender((n) => n + 1),
			// a chunk that fails to load leaves the space empty rather than breaking the page
			() => {},
		);
		return () => {
			live = false;
		};
	}, [character, art]);
	return art;
}

/**
 * The agent's character, with no circle behind it. `done` is the idle drawing plus a check in the
 * corner. Decorative unless `label` names it.
 */
export function AgentAvatar({
	character,
	state = "idle",
	size = 32,
	className,
	label,
}: {
	character: AvatarId;
	state?: AvatarState;
	size?: number;
	className?: string;
	label?: string;
}) {
	const art = useArt(character);
	const prefix = `aa${useId().replace(/[^\w-]/g, "")}`;
	const check = Math.max(10, Math.round(size * 0.22));
	return (
		<span
			className={cn("relative inline-block flex-none", className)}
			style={{ width: size, height: size }}
			{...(label
				? { role: "img", "aria-label": label }
				: { "aria-hidden": true })}
		>
			{art && (
				<>
					{/* React hoists this into <head> once per character */}
					<style href={scopeOf(character)} precedence="default">
						{art.css}
					</style>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 64 64"
						width={size}
						height={size}
						aria-hidden="true"
						className={cn(
							"block",
							scopeOf(character),
							state === "done" ? "idle" : state,
							// small and at rest, a drawing holds still: twenty bobbing in a list is noise
							size < 48 && state !== "working" && "still",
						)}
						// biome-ignore lint/security/noDangerouslySetInnerHtml: our own drawings from src/assets, not user content
						dangerouslySetInnerHTML={{ __html: numbered(art, prefix) }}
					/>
				</>
			)}
			{state === "done" && (
				<Icon
					name="check"
					data-check=""
					size={check}
					strokeWidth={2.6}
					className="absolute right-[6%] bottom-[8%] text-[var(--text)] drop-shadow-[0_1px_2px_#000]"
				/>
			)}
		</span>
	);
}
