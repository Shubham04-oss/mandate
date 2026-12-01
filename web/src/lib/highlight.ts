import type { HighlighterCore, ThemedToken } from "shiki/core";

/**
 * Syntax highlighting for code in replies, after shadcn/ui's Code Block: Shiki's core with its
 * JavaScript regex engine, so no WebAssembly (the CSP allows none) and no HTML strings (tokens
 * become spans). The core and each language load only when a reply first shows that language.
 */
const LANGS = {
	bash: () => import("@shikijs/langs/shellscript"),
	css: () => import("@shikijs/langs/css"),
	diff: () => import("@shikijs/langs/diff"),
	go: () => import("@shikijs/langs/go"),
	html: () => import("@shikijs/langs/html"),
	javascript: () => import("@shikijs/langs/javascript"),
	json: () => import("@shikijs/langs/json"),
	markdown: () => import("@shikijs/langs/markdown"),
	python: () => import("@shikijs/langs/python"),
	rust: () => import("@shikijs/langs/rust"),
	sql: () => import("@shikijs/langs/sql"),
	tsx: () => import("@shikijs/langs/tsx"),
	typescript: () => import("@shikijs/langs/typescript"),
	yaml: () => import("@shikijs/langs/yaml"),
} as const;
type Lang = keyof typeof LANGS;

const ALIASES: Record<string, Lang> = {
	sh: "bash",
	shell: "bash",
	shellscript: "bash",
	zsh: "bash",
	js: "javascript",
	jsx: "javascript",
	jsonc: "json",
	md: "markdown",
	py: "python",
	rs: "rust",
	ts: "typescript",
	yml: "yaml",
};

/** The language a fence names, as one we highlight, or null for plain text. */
export function knownLang(name: string | undefined): Lang | null {
	const key = (name ?? "").toLowerCase();
	if (key in LANGS) return key as Lang;
	return ALIASES[key] ?? null;
}

let core: Promise<HighlighterCore> | null = null;
const loaded = new Map<Lang, Promise<void>>();

function highlighter(): Promise<HighlighterCore> {
	core ??= (async () => {
		const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] =
			await Promise.all([
				import("shiki/core"),
				import("shiki/engine/javascript"),
			]);
		return createHighlighterCore({
			themes: [
				import("@shikijs/themes/github-light"),
				import("@shikijs/themes/github-dark-default"),
			],
			langs: [],
			// a few grammars use patterns the JS engine can't match exactly; it then colours less
			engine: createJavaScriptRegexEngine({ forgiving: true }),
		});
	})();
	return core;
}

/** One coloured piece of a line: its text and its colour in each theme. */
export type Token = { content: string; light?: string; dark?: string };

/** The code as coloured lines, or null when its language isn't one we highlight. */
export async function highlight(
	code: string,
	name: string | undefined,
): Promise<Token[][] | null> {
	const lang = knownLang(name);
	if (!lang) return null;
	const h = await highlighter();
	let ready = loaded.get(lang);
	if (!ready) {
		ready = h.loadLanguage(LANGS[lang]());
		loaded.set(lang, ready);
	}
	await ready;
	const { tokens } = h.codeToTokens(code, {
		lang,
		themes: { light: "github-light", dark: "github-dark-default" },
		defaultColor: false,
	});
	return tokens.map((line) => line.map(toToken));
}

function toToken(t: ThemedToken): Token {
	const style = (t.htmlStyle ?? {}) as Record<string, string>;
	return {
		content: t.content,
		light: style["--shiki-light"],
		dark: style["--shiki-dark"],
	};
}
