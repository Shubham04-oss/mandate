// Builds the agent avatar assets (web/src/assets/agent-avatars): 30 star-and-moon characters, each
// as three self-contained, animated SVGs (idle, working, sleeping). Run: node scripts/agent-avatars.mjs
// Each file carries its own CSS, so it animates as an <img> too; inlined, swap the root class.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/assets/agent-avatars",
);

const STAR =
	"M0-8L2-2.75L7.61-2.47L3.23 1.05L4.7 6.47L0 3.4L-4.7 6.47L-3.23 1.05L-7.61-2.47L-2-2.75Z";
const st = (x, y, s, c, sw = 2) =>
	`<use href="#S" transform="translate(${x} ${y}) scale(${s})" fill="${c}" stroke="${c}" stroke-width="${sw}"/>`;
const tw = (x, y, s, c, delay) =>
	`<g class="tw"${delay ? ` style="animation-delay:${delay}s"` : ""}>${st(x, y, s, c)}</g>`;

/** The cast. `t` places the 120-unit drawing in the 64 box; `bob` is a working move for the body. */
const cast = [
	{
		id: "sleepy-moon",
		zz: "left",
		name: "Sleepy Moon",
		working: "Rocks while its nightcap wobbles",
		t: "translate(30 36) scale(0.44)",
		bob: "rock",
		art: `<path d="M15 -45A48 48 0 1 0 42 30A42 42 0 1 1 15 -45Z" fill="#f5c451"/>
<circle cx="-28" cy="-16" r="5" fill="#e0a93a"/><circle cx="-16" cy="28" r="4" fill="#e0a93a"/>
<g class="wv" style="transform-origin:20% 90%"><path d="M-24 -36Q0 -82 42 -62Q24 -58 16 -46Q-4 -50 -24 -36Z" fill="#6c7bff"/><path d="M-8 -60Q2 -66 12 -64L16 -56Q4 -58 -4 -52Z" fill="#a9b8ff"/><path d="M-28 -32Q-6 -52 18 -46L22 -39Q0 -45 -22 -25Z" fill="#f6efe4"/>${st(44, -62, 1, "#fff3c4", 2.5)}</g>
<g class="eo"><ellipse cx="-30" cy="-5" rx="4" ry="5.5" fill="#7a4b00"/></g>
<g class="ec"><path d="M-36 -6q6 5 12 0" stroke="#7a4b00" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
<circle cx="-36" cy="8" r="5" fill="#f29a7a"/>
<path d="M-26 16q4 3 8 0" stroke="#7a4b00" stroke-width="3" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "star-kid",
		name: "Star Kid",
		working: "Wiggles while its trail flickers",
		t: "translate(34 30) scale(0.42)",
		bob: "wig",
		art: `<g class="bm"><path d="M-34 36L-62 54M-40 26L-64 34M-26 44L-44 62" stroke="#ffcf4a" stroke-width="5" stroke-linecap="round" opacity="0.55"/></g>
${st(0, 0, 6, "#e89a1f", 2.6)}${st(0, 0, 5.6, "#ffcf4a", 1.6)}
<path d="M-6 -30Q-2 -38 2 -30" stroke="#fff3c4" stroke-width="3.5" fill="none" stroke-linecap="round"/>
<g class="eo"><ellipse cx="-11" cy="0" rx="5.5" ry="7.5" fill="#3a2a10"/><ellipse cx="11" cy="0" rx="5.5" ry="7.5" fill="#3a2a10"/><circle cx="-9" cy="-3" r="2.2" fill="#fff"/><circle cx="13" cy="-3" r="2.2" fill="#fff"/></g>
<g class="ec"><path d="M-16 0q5 4 10 0M6 0q5 4 10 0" stroke="#3a2a10" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
<circle cx="-21" cy="11" r="4.5" fill="#ff8fab"/><circle cx="21" cy="11" r="4.5" fill="#ff8fab"/>
<path d="M-7 11Q0 21 7 11Z" fill="#3a2a10"/>`,
	},
	{
		id: "moon-mech",
		name: "Moon Mech",
		working: "Antenna moon pulses, eyes scan, grille blinks",
		t: "translate(32 37) scale(0.42)",
		art: `<line x1="0" y1="-40" x2="0" y2="-56" stroke="#8a96b8" stroke-width="3.5" stroke-linecap="round"/>
<g class="pl"><path d="M2 -72A8 8 0 1 0 9 -59A6.5 6.5 0 1 1 2 -72Z" fill="#f5c451"/></g>
<rect x="-46" y="-18" width="10" height="22" rx="4" fill="#8a96b8"/><rect x="36" y="-18" width="10" height="22" rx="4" fill="#8a96b8"/>
<rect x="-8" y="18" width="16" height="8" fill="#8a96b8"/>
<rect x="-26" y="24" width="52" height="32" rx="10" fill="#9aa6c8"/>
${st(0, 40, 1, "#f5c451", 1.5)}
<rect x="-38" y="-40" width="76" height="62" rx="16" fill="#b9c3dd"/>
<rect x="-38" y="8" width="76" height="14" rx="7" fill="#a5b0cf"/>
<rect x="-28" y="-30" width="56" height="30" rx="15" fill="#1c2440"/>
<g class="sc"><g class="eo"><path d="M-17 -13q6-7 12 0M5 -13q6-7 12 0" stroke="#7fe3ff" stroke-width="3.5" fill="none" stroke-linecap="round"/></g></g>
<g class="ec"><path d="M-17 -15h12M5 -15h12" stroke="#7fe3ff" stroke-width="3.5" stroke-linecap="round" opacity="0.6"/></g>
<g class="bm"><path d="M-8 11v6M0 11v6M8 11v6" stroke="#6f7ba0" stroke-width="3" stroke-linecap="round"/></g>`,
	},
	{
		id: "planet-pal",
		name: "Planet Pal",
		working: "Headphones bop while its moon swings round",
		t: "translate(32 35) scale(0.44)",
		zz: "left",
		art: `<g transform="rotate(-18)"><ellipse cx="0" cy="0" rx="62" ry="15" fill="none" stroke="#f2a65a" stroke-width="5.5"/></g>
<g class="hop"><path d="M-42 -4A42 42 0 0 1 42 -4" stroke="#2a1b4a" stroke-width="5.5" fill="none" stroke-linecap="round"/></g>
<circle r="38" fill="#b48cff"/>
<circle cx="20" cy="-20" r="6" fill="#9a6fe8"/><circle cx="26" cy="6" r="4" fill="#9a6fe8"/>
<g class="hop"><rect x="-50" y="-14" width="11" height="20" rx="5" fill="#ff8fab"/><rect x="39" y="-14" width="11" height="20" rx="5" fill="#ff8fab"/></g>
<g class="eo"><circle cx="-12" cy="-8" r="5" fill="#2a1b4a"/><circle cx="12" cy="-8" r="5" fill="#2a1b4a"/><circle cx="-10.5" cy="-9.5" r="1.7" fill="#fff"/><circle cx="13.5" cy="-9.5" r="1.7" fill="#fff"/></g>
<g class="ec"><path d="M-17 -8q5 4 10 0M7 -8q5 4 10 0" stroke="#2a1b4a" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
<circle cx="-21" cy="1" r="4" fill="#ff8fab"/><circle cx="21" cy="1" r="4" fill="#ff8fab"/>
<path d="M-6 1q6 6 12 0" stroke="#2a1b4a" stroke-width="3" fill="none" stroke-linecap="round"/>
<g transform="rotate(-18)"><path d="M-62 0A62 15 0 0 0 62 0" fill="none" stroke="#f2a65a" stroke-width="5.5" stroke-linecap="round"/></g>
<g class="orbit"><path d="M50 -58A9 9 0 1 0 57 -45A7.5 7.5 0 1 1 50 -58Z" fill="#c9d4ee"/></g>`,
	},
	{
		id: "astro-kitty",
		name: "Astro Kitty",
		working: "Ears twitch and eyes scan the visor",
		t: "translate(32 33) scale(0.46)",
		art: `<g class="tc" style="transform-origin:70% 100%"><path d="M-32 -22L-28 -56L-6 -38Z" fill="#e8dccb" stroke="#cdbfa9" stroke-width="2.5" stroke-linejoin="round"/><path d="M-27 -30L-25 -47L-13 -38Z" fill="#ff8fab"/></g>
<g class="tc" style="transform-origin:30% 100%;animation-delay:.3s"><path d="M32 -22L28 -56L6 -38Z" fill="#e8dccb" stroke="#cdbfa9" stroke-width="2.5" stroke-linejoin="round"/><path d="M27 -30L25 -47L13 -38Z" fill="#ff8fab"/></g>
<circle r="40" fill="#e8dccb" stroke="#cdbfa9" stroke-width="2.5"/>
<circle cx="40" cy="2" r="6" fill="#f5b93a"/><circle cx="-40" cy="2" r="6" fill="#f5b93a"/>
<rect x="-30" y="-20" width="60" height="38" rx="19" fill="#1c2440"/>
<path d="M18 -15A6 6 0 1 0 24 -6A5 5 0 1 1 18 -15Z" fill="#c9d4ee" opacity="0.7"/>
<g class="sc"><g class="eo"><ellipse cx="-11" cy="-1" rx="4" ry="6" fill="#9cf2a0"/><ellipse cx="11" cy="-1" rx="4" ry="6" fill="#9cf2a0"/></g></g>
<g class="ec"><path d="M-15 -1q4 3.5 8 0M7 -1q4 3.5 8 0" stroke="#9cf2a0" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<path d="M-3 6h6l-3 3.5z" fill="#ff8fab"/>
<path d="M-8 10L-24 8M8 10L24 8" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/>
<rect x="-22" y="34" width="44" height="10" rx="5" fill="#6c7bff"/>
${st(0, 48, 0.8, "#f5c451")}`,
	},
	{
		id: "comet-kid",
		zz: "left",
		name: "Comet Kid",
		working: "Jitters at full speed while its tail flares",
		t: "translate(28 36) scale(0.42)",
		bob: "shake",
		art: `<g class="fl dim" style="transform-origin:0% 100%"><line x1="4" y1="-24" x2="36" y2="-66" stroke="#ffcf4a" stroke-width="10" stroke-linecap="round" opacity="0.6"/><line x1="14" y1="-14" x2="60" y2="-58" stroke="#7fe3ff" stroke-width="15" stroke-linecap="round" opacity="0.5"/><line x1="24" y1="-4" x2="66" y2="-32" stroke="#b48cff" stroke-width="10" stroke-linecap="round" opacity="0.6"/></g>
<circle cx="-4" cy="10" r="38" fill="#ffb347"/>
<circle cx="-6" cy="8" r="34" fill="#ffd166"/>
<path d="M-28 -12Q-24 -20 -16 -22" stroke="#fff3c4" stroke-width="3.5" fill="none" stroke-linecap="round"/>
<g class="eo"><path d="M-24 -4L-11 0M10 -4L-3 0" stroke="#3a2410" stroke-width="3.5" stroke-linecap="round"/><circle cx="-16" cy="8" r="5" fill="#3a2410"/><circle cx="4" cy="8" r="5" fill="#3a2410"/><circle cx="-14.5" cy="6.5" r="1.7" fill="#fff"/><circle cx="5.5" cy="6.5" r="1.7" fill="#fff"/></g>
<g class="ec"><path d="M-21 8q5 4 10 0M-1 8q5 4 10 0" stroke="#3a2410" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
<path d="M-14 20Q-6 28 2 20" stroke="#3a2410" stroke-width="3" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "lunar-owl",
		name: "Lunar Owl",
		working: "Flaps its wings fast",
		t: "translate(32 31) scale(0.5)",
		art: `<path d="M-36 48Q0 66 36 48Q0 58 -36 48Z" fill="#f5c451"/>
<path d="M-30 -22L-34 -46L-14 -32Z" fill="#6b5ca5"/><path d="M30 -22L34 -46L14 -32Z" fill="#6b5ca5"/>
<g class="fa" style="transform-origin:100% 0%"><path d="M-30 -2Q-52 20 -36 44Q-26 28 -24 8Z" fill="#554889"/></g>
<g class="fb" style="transform-origin:0% 0%"><path d="M30 -2Q52 20 36 44Q26 28 24 8Z" fill="#554889"/></g>
<ellipse cx="0" cy="6" rx="32" ry="40" fill="#6b5ca5"/>
<ellipse cx="0" cy="20" rx="21" ry="23" fill="#c9bdf0"/>
<path d="M-12 14q4 4 8 0q4 4 8 0q4 4 8 0M-8 24q4 4 8 0q4 4 8 0M-4 34q4 4 8 0" stroke="#a594dc" stroke-width="2.2" fill="none" stroke-linecap="round"/>
<circle cx="-13" cy="-8" r="14" fill="#e8e1fb"/><circle cx="13" cy="-8" r="14" fill="#e8e1fb"/>
<path d="M-22 -24A10 10 0 0 1 -4 -24A13 13 0 0 0 -22 -24Z" fill="#f5c451"/><path d="M4 -24A10 10 0 0 1 22 -24A13 13 0 0 0 4 -24Z" fill="#f5c451"/>
<g class="eo"><circle cx="-13" cy="-8" r="8" fill="#f5c451"/><circle cx="13" cy="-8" r="8" fill="#f5c451"/><circle cx="-13" cy="-8" r="5" fill="#1c1640"/><circle cx="13" cy="-8" r="5" fill="#1c1640"/><circle cx="-11" cy="-10" r="1.8" fill="#fff"/><circle cx="15" cy="-10" r="1.8" fill="#fff"/></g>
<g class="ec"><path d="M-20 -8q7 6 14 0M6 -8q7 6 14 0" stroke="#1c1640" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
<path d="M-4 2L4 2L0 9Z" fill="#f2a65a"/>
<path d="M-12 47h8M4 47h8" stroke="#f2a65a" stroke-width="4" stroke-linecap="round"/>`,
	},
	{
		id: "star-jelly",
		name: "Star Jelly",
		working: "Tentacles swish as it bobs",
		t: "translate(32 30) scale(0.5)",
		art: `<g class="sw" style="transform-origin:50% 0%"><path d="M-20 8q-6 10 0 20q6 10 0 20" stroke="#9be7ff" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M-7 8q6 10 0 20q-6 10 0 16" stroke="#ffb3d1" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M7 8q-6 10 0 20q6 10 0 22" stroke="#c9a8ff" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M20 8q6 10 0 20q-6 10 0 14" stroke="#9be7ff" stroke-width="4" fill="none" stroke-linecap="round"/></g>
<path d="M-36 10Q-38 -40 0 -40Q38 -40 36 10Q28 4 18 10Q9 4 0 10Q-9 4 -18 10Q-28 4 -36 10Z" fill="#b48cff"/>
<path d="M-27 4Q-27 -30 0 -32Q27 -30 27 4Q20 0 14 4Q7 0 0 4Q-7 0 -14 4Q-20 0 -27 4Z" fill="#c4a3ff"/>
<path d="M-24 -20Q-20 -31 -10 -34" stroke="#ede3ff" stroke-width="3.5" fill="none" stroke-linecap="round"/>
${tw(-20, -12, 0.6, "#fff3c4")}${tw(21, -18, 0.5, "#fff3c4", -1.2)}
<circle cx="6" cy="-30" r="1.8" fill="#fff3c4"/>
<g class="eo"><ellipse cx="-9" cy="-6" rx="4.5" ry="6" fill="#2a1b4a"/><ellipse cx="9" cy="-6" rx="4.5" ry="6" fill="#2a1b4a"/><circle cx="-7.5" cy="-8.5" r="1.7" fill="#fff"/><circle cx="10.5" cy="-8.5" r="1.7" fill="#fff"/></g>
<g class="ec"><path d="M-13 -6q4 3.5 8 0M5 -6q4 3.5 8 0" stroke="#2a1b4a" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-17" cy="0" r="3.5" fill="#ff8fab"/><circle cx="17" cy="0" r="3.5" fill="#ff8fab"/>
<path d="M-4 2q4 4 8 0" stroke="#2a1b4a" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "moon-bunny",
		name: "Moon Bunny",
		working: "Ears twitch and the star pulses in its paws",
		t: "translate(32 34) scale(0.5)",
		art: `<path d="M-46 26Q0 72 46 26Q0 54 -46 26Z" fill="#f5c451"/>
<circle cx="-24" cy="44" r="2.5" fill="#e0a93a"/><circle cx="20" cy="46" r="2" fill="#e0a93a"/>
<g class="tc" style="transform-origin:70% 100%"><path d="M-17 -20Q-26 -58 -11 -60Q-2 -56 -5 -20Z" fill="#e6defa" stroke="#cbbfe8" stroke-width="2.5"/><path d="M-13 -25Q-18 -50 -11 -54Q-7 -50 -9 -25Z" fill="#ffb3d1"/></g>
<g class="tc" style="transform-origin:30% 100%;animation-delay:.3s"><path d="M5 -20Q4 -56 17 -58Q29 -50 15 -20Z" fill="#e6defa" stroke="#cbbfe8" stroke-width="2.5"/><path d="M9 -25Q9 -50 16 -52Q22 -46 12 -25Z" fill="#ffb3d1"/></g>
<ellipse cx="0" cy="24" rx="24" ry="19" fill="#e6defa" stroke="#cbbfe8" stroke-width="2.5"/>
<ellipse cx="-14" cy="40" rx="8" ry="4.5" fill="#d6cbf3"/><ellipse cx="14" cy="40" rx="8" ry="4.5" fill="#d6cbf3"/>
<circle cx="0" cy="-6" r="24" fill="#e6defa" stroke="#cbbfe8" stroke-width="2.5"/>
<g class="pl">${st(0, 24, 1.4, "#ffcf4a")}</g>
<circle cx="-11" cy="25" r="5" fill="#f1ecff" stroke="#cbbfe8" stroke-width="1.5"/><circle cx="11" cy="25" r="5" fill="#f1ecff" stroke="#cbbfe8" stroke-width="1.5"/>
<g class="eo"><circle cx="-9" cy="-7" r="4.5" fill="#2a1b4a"/><circle cx="9" cy="-7" r="4.5" fill="#2a1b4a"/><circle cx="-7.5" cy="-8.5" r="1.6" fill="#fff"/><circle cx="10.5" cy="-8.5" r="1.6" fill="#fff"/></g>
<g class="ec"><path d="M-13 -7q4 3.5 8 0M5 -7q4 3.5 8 0" stroke="#2a1b4a" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-16" cy="2" r="4" fill="#ffb3d1"/><circle cx="16" cy="2" r="4" fill="#ffb3d1"/>
<path d="M-2.5 1h5l-2.5 3z" fill="#ff8fab"/>
<path d="M-4 6q2 3 4 0q2 3 4 0" stroke="#2a1b4a" stroke-width="2" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "night-lantern",
		name: "Night Lantern",
		working: "Flame flickers and the glow pulses",
		t: "translate(32 37) scale(0.5)",
		art: `<circle cx="0" cy="-52" r="6" stroke="#8a96b8" stroke-width="3.5" fill="none"/>
<path d="M-16 -40h32l-6 -6h-20z" fill="#5a6480"/>
<rect x="-24" y="-34" width="48" height="58" rx="12" fill="#2b3150"/>
<g class="bm dim"><rect x="-19" y="-29" width="38" height="48" rx="9" fill="#ffe08a" opacity="0.32"/></g>
<g class="fl dim" style="transform-origin:50% 100%"><path d="M0 -26Q12 -14 7 -4Q3 1 -2 0Q-9 -3 -7 -12Q-5 -19 0 -26Z" fill="#ffcf4a"/><path d="M1 -15Q5 -9 3 -5Q-1 -3 -2 -7Q-2 -11 1 -15Z" fill="#fff3c4"/></g>
<rect x="-28" y="-34" width="6" height="58" rx="3" fill="#6f7ba0"/><rect x="22" y="-34" width="6" height="58" rx="3" fill="#6f7ba0"/>
<rect x="-24" y="-42" width="48" height="10" rx="5" fill="#6f7ba0"/>
<rect x="-28" y="22" width="56" height="10" rx="5" fill="#6f7ba0"/>
<g class="eo"><circle cx="-9" cy="6" r="4.5" fill="#fff3c4"/><circle cx="9" cy="6" r="4.5" fill="#fff3c4"/><circle cx="-8" cy="7" r="2" fill="#2b3150"/><circle cx="10" cy="7" r="2" fill="#2b3150"/></g>
<g class="ec"><path d="M-13 6q4 3.5 8 0M5 6q4 3.5 8 0" stroke="#fff3c4" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-15" cy="13" r="3" fill="#ff9f7a" opacity="0.7"/><circle cx="15" cy="13" r="3" fill="#ff9f7a" opacity="0.7"/>
<path d="M-4 13q4 4 8 0" stroke="#fff3c4" stroke-width="2.5" fill="none" stroke-linecap="round"/>
${tw(-38, -20, 0.5, "#ffcf4a")}`,
	},
	{
		id: "nebula-ghost",
		name: "Nebula Ghost",
		working: "Rocks and waves at you",
		t: "translate(32 34) scale(0.5)",
		bob: "rock",
		art: `<path d="M-30 4q-10 2 -13 11" stroke="#7d6bd6" stroke-width="8" fill="none" stroke-linecap="round"/>
<g class="wv" style="transform-origin:0% 100%"><path d="M30 2q10 -4 13 -14" stroke="#7d6bd6" stroke-width="8" fill="none" stroke-linecap="round"/></g>
<path d="M-30 40V-6Q-30 -44 0 -44Q30 -44 30 -6V40Q24 34 18 40Q12 46 6 40Q0 34 -6 40Q-12 46 -18 40Q-24 34 -30 40Z" fill="#7d6bd6"/>
<ellipse cx="-9" cy="18" rx="15" ry="9" fill="#9384e6"/>
<ellipse cx="12" cy="28" rx="11" ry="7" fill="#e18fd0" opacity="0.55"/>
<path d="M-22 -24Q-18 -36 -6 -38" stroke="#b3a8f2" stroke-width="3.5" fill="none" stroke-linecap="round"/>
<path d="M10 -58A9 9 0 1 0 20 -44A7.5 7.5 0 1 1 10 -58Z" fill="#f5c451"/>
${tw(14, 12, 0.6, "#fff3c4")}${tw(-15, 27, 0.5, "#fff3c4", -1.1)}
<circle cx="2" cy="22" r="1.6" fill="#fff3c4"/><circle cx="-20" cy="8" r="1.3" fill="#fff3c4"/>
<g class="eo"><ellipse cx="-10" cy="-12" rx="5" ry="7" fill="#1c1640"/><ellipse cx="10" cy="-12" rx="5" ry="7" fill="#1c1640"/><circle cx="-8.5" cy="-14.5" r="1.8" fill="#fff"/><circle cx="11.5" cy="-14.5" r="1.8" fill="#fff"/></g>
<g class="ec"><path d="M-15 -11q5 4 10 0M5 -11q5 4 10 0" stroke="#1c1640" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-18" cy="-3" r="3.5" fill="#ff8fab"/><circle cx="18" cy="-3" r="3.5" fill="#ff8fab"/>
<path d="M-4 -2q4 5 8 0" stroke="#1c1640" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "star-whale",
		name: "Star Whale",
		working: "Spouts a star as its tail flaps",
		t: "translate(29 36) scale(0.5)",
		art: `<g class="wv" style="transform-origin:0% 50%"><path d="M38 -2Q50 -6 56 -20Q59 -6 54 2Q61 8 59 18Q48 8 38 8Z" fill="#4f7fd9"/></g>
<path d="M-44 8Q-44 -30 -4 -30Q34 -30 40 0Q44 26 10 30H-30Q-44 28 -44 8Z" fill="#4f7fd9"/>
<path d="M-41 14Q-30 28 6 27Q30 25 39 8Q20 20 -10 18Q-30 16 -41 14Z" fill="#a9c8ff"/>
<path d="M-6 22Q-2 36 10 38Q8 28 4 22Z" fill="#3d67bf"/>
<path d="M-30 -14Q-24 -24 -12 -27" stroke="#7da3ee" stroke-width="3.5" fill="none" stroke-linecap="round"/>
${tw(10, -16, 0.6, "#fff3c4")}
<circle cx="22" cy="-10" r="1.8" fill="#fff3c4"/><circle cx="0" cy="-22" r="1.4" fill="#fff3c4"/>
<g class="pf" style="transform-origin:50% 100%"><path d="M-14 -32Q-16 -40 -22 -44M-14 -32Q-12 -42 -6 -46" stroke="#9be7ff" stroke-width="3.5" fill="none" stroke-linecap="round"/>${st(-14, -50, 0.75, "#ffcf4a")}</g>
<g class="eo"><circle cx="-26" cy="-4" r="4.5" fill="#14213d"/><circle cx="-24.5" cy="-5.5" r="1.6" fill="#fff"/></g>
<g class="ec"><path d="M-30 -4q4 3.5 8 0" stroke="#14213d" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-31" cy="6" r="4" fill="#ffb3d1"/>
<path d="M-40 6q7 6 15 2" stroke="#14213d" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "rocket",
		name: "Rocket",
		working: "Flame roars and the body rattles",
		t: "translate(32 28) scale(0.5)",
		bob: "shake",
		art: `<g class="fl dim" style="transform-origin:50% 0%"><path d="M-10 30Q0 60 10 30Z" fill="#ff9f43"/><path d="M-5 30Q0 46 5 30Z" fill="#ffe08a"/></g>
<path d="M-18 8L-32 32L-16 28Z" fill="#ff6b6b"/><path d="M18 8L32 32L16 28Z" fill="#ff6b6b"/>
<path d="M0 -50Q22 -30 20 10L16 30H-16L-20 10Q-22 -30 0 -50Z" fill="#eef1fb" stroke="#c9d0e6" stroke-width="2.5" stroke-linejoin="round"/>
<path d="M0 -50Q14 -38 17 -26H-17Q-14 -38 0 -50Z" fill="#ff6b6b"/>
<rect x="-17" y="18" width="34" height="5" fill="#c9d0e6"/>
<circle cx="0" cy="-4" r="13" fill="#6c7bff"/><circle cx="0" cy="-4" r="10" fill="#1c2440"/>
<g class="eo"><circle cx="-4.5" cy="-5" r="2.6" fill="#7fe3ff"/><circle cx="4.5" cy="-5" r="2.6" fill="#7fe3ff"/></g>
<g class="ec"><path d="M-7 -5q2.5 2 5 0M2 -5q2.5 2 5 0" stroke="#7fe3ff" stroke-width="2" fill="none" stroke-linecap="round"/></g>
<path d="M-3 1q3 3 6 0" stroke="#7fe3ff" stroke-width="1.8" fill="none" stroke-linecap="round"/>
${tw(30, -32, 0.6, "#ffcf4a")}`,
	},
	{
		id: "moon-fox",
		name: "Moon Fox",
		working: "Ears twitch and its tail wags",
		t: "translate(30 32) scale(0.5)",
		art: `<g class="wv" style="transform-origin:0% 100%"><path d="M14 34Q54 32 46 -4Q42 14 20 20Z" fill="#ff9f43"/><path d="M46 -4Q51 8 44 14Q44 4 40 0Z" fill="#fff3e0"/></g>
<ellipse cx="0" cy="26" rx="22" ry="18" fill="#ff9f43"/>
<path d="M-10 12Q0 42 10 12Z" fill="#fff3e0"/>
<ellipse cx="-9" cy="42" rx="7" ry="4" fill="#e8872f"/><ellipse cx="9" cy="42" rx="7" ry="4" fill="#e8872f"/>
<g class="tc" style="transform-origin:70% 100%"><path d="M-26 -18L-22 -46L-4 -28Z" fill="#ff9f43"/><path d="M-21 -24L-20 -38L-10 -29Z" fill="#3a2410"/></g>
<g class="tc" style="transform-origin:30% 100%;animation-delay:.3s"><path d="M26 -18L22 -46L4 -28Z" fill="#ff9f43"/><path d="M21 -24L20 -38L10 -29Z" fill="#3a2410"/></g>
<path d="M-30 -16Q-28 10 0 16Q28 10 30 -16Q20 -30 0 -30Q-20 -30 -30 -16Z" fill="#ff9f43"/>
<path d="M-15 2Q0 18 15 2Q8 -2 0 4Q-8 -2 -15 2Z" fill="#fff3e0"/>
<path d="M-3 -26A5 5 0 1 0 4 -18A4 4 0 1 1 -3 -26Z" fill="#fff3c4"/>
<g class="eo"><circle cx="-10" cy="-8" r="4" fill="#3a2410"/><circle cx="10" cy="-8" r="4" fill="#3a2410"/><circle cx="-8.7" cy="-9.3" r="1.4" fill="#fff"/><circle cx="11.3" cy="-9.3" r="1.4" fill="#fff"/></g>
<g class="ec"><path d="M-14 -8q4 3.5 8 0M6 -8q4 3.5 8 0" stroke="#3a2410" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="0" cy="5" r="3" fill="#3a2410"/>`,
	},
	{
		id: "cosmic-bee",
		name: "Cosmic Bee",
		working: "Wings buzz and antenna stars twinkle",
		t: "translate(32 33) scale(0.5)",
		art: `<g class="fa" style="transform-origin:100% 100%"><ellipse cx="-16" cy="-30" rx="11" ry="16" transform="rotate(-25 -16 -30)" fill="#cfeeff" stroke="#a9d8f2" stroke-width="2"/></g>
<g class="fb" style="transform-origin:0% 100%"><ellipse cx="16" cy="-30" rx="11" ry="16" transform="rotate(25 16 -30)" fill="#cfeeff" stroke="#a9d8f2" stroke-width="2"/></g>
<path d="M-8 -22Q-14 -38 -20 -40M8 -22Q14 -38 20 -40" stroke="#3a2a10" stroke-width="3" fill="none" stroke-linecap="round"/>
${tw(-21, -43, 0.55, "#ffcf4a")}${tw(21, -43, 0.55, "#ffcf4a", -1)}
<path d="M-4 36L0 45L4 36Z" fill="#3a2a10"/>
<ellipse cx="0" cy="8" rx="28" ry="30" fill="#ffcf4a"/>
<path d="M-27 14Q0 22 27 14M-21 28Q0 36 21 28" stroke="#3a2a10" stroke-width="6" fill="none" stroke-linecap="round"/>
<g class="eo"><circle cx="-10" cy="-6" r="4.5" fill="#3a2a10"/><circle cx="10" cy="-6" r="4.5" fill="#3a2a10"/><circle cx="-8.5" cy="-7.5" r="1.6" fill="#fff"/><circle cx="11.5" cy="-7.5" r="1.6" fill="#fff"/></g>
<g class="ec"><path d="M-14 -6q4 3.5 8 0M6 -6q4 3.5 8 0" stroke="#3a2a10" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-18" cy="1" r="3.5" fill="#ff8fab"/><circle cx="18" cy="1" r="3.5" fill="#ff8fab"/>
<path d="M-4 1q4 4 8 0" stroke="#3a2a10" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "moon-frog",
		name: "Moon Frog",
		working: "Its crescent crown pulses",
		t: "translate(32 32) scale(0.5)",
		art: `<ellipse cx="-22" cy="40" rx="10" ry="4" fill="#4bb174"/><ellipse cx="22" cy="40" rx="10" ry="4" fill="#4bb174"/>
<ellipse cx="0" cy="18" rx="32" ry="24" fill="#5fc98a"/>
<ellipse cx="0" cy="26" rx="18" ry="12" fill="#c8f2d6"/>
<circle cx="-16" cy="-12" r="12" fill="#5fc98a"/><circle cx="16" cy="-12" r="12" fill="#5fc98a"/>
<ellipse cx="0" cy="2" rx="30" ry="18" fill="#5fc98a"/>
<circle cx="-16" cy="-13" r="8" fill="#f6fff8"/><circle cx="16" cy="-13" r="8" fill="#f6fff8"/>
<g class="eo"><circle cx="-16" cy="-13" r="4.5" fill="#14322a"/><circle cx="16" cy="-13" r="4.5" fill="#14322a"/><circle cx="-14.5" cy="-14.5" r="1.6" fill="#fff"/><circle cx="17.5" cy="-14.5" r="1.6" fill="#fff"/></g>
<g class="ec"><path d="M-21 -13q5 4 10 0M11 -13q5 4 10 0" stroke="#14322a" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<g class="pl"><path d="M-6 -30A8 8 0 1 0 6 -22A6.5 6.5 0 1 1 -6 -30Z" fill="#f5c451"/></g>
<circle cx="-22" cy="7" r="4" fill="#ff9fb1"/><circle cx="22" cy="7" r="4" fill="#ff9fb1"/>
<path d="M-14 7Q0 18 14 7" stroke="#14322a" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "ufo-pal",
		name: "UFO Pal",
		working: "Tractor beam pulses and the lights chase",
		t: "translate(32 30) scale(0.5)",
		art: `<g class="bm dim"><path d="M-14 12L-28 52H28L14 12Z" fill="#9be7ff" opacity="0.25"/></g>
<ellipse cx="0" cy="4" rx="42" ry="13" fill="#8a96b8"/>
<ellipse cx="0" cy="-2" rx="30" ry="7" fill="#b9c3dd"/>
<path d="M-5 -24l-4 -8M5 -24l4 -8" stroke="#8ee07a" stroke-width="2.5" stroke-linecap="round"/><circle cx="-9" cy="-33" r="2.2" fill="#8ee07a"/><circle cx="9" cy="-33" r="2.2" fill="#8ee07a"/>
<circle cx="0" cy="-13" r="12" fill="#8ee07a"/>
<g class="eo"><ellipse cx="-4.5" cy="-15" rx="2.6" ry="3.6" fill="#14322a"/><ellipse cx="4.5" cy="-15" rx="2.6" ry="3.6" fill="#14322a"/></g>
<g class="ec"><path d="M-7 -15q2.5 2 5 0M2 -15q2.5 2 5 0" stroke="#14322a" stroke-width="2" fill="none" stroke-linecap="round"/></g>
<path d="M-3 -8q3 2.5 6 0" stroke="#14322a" stroke-width="1.8" fill="none" stroke-linecap="round"/>
<path d="M-20 -4Q-20 -36 0 -36Q20 -36 20 -4Z" fill="#9be7ff" opacity="0.4" stroke="#7fcbe6" stroke-width="2"/>
<path d="M-14 -16Q-12 -27 -4 -31" stroke="#ffffff" stroke-width="2.5" fill="none" stroke-linecap="round" opacity="0.8"/>
<g class="tw"><circle cx="-28" cy="6" r="3.5" fill="#ffcf4a"/></g><g class="tw" style="animation-delay:-.8s"><circle cx="0" cy="11" r="3.5" fill="#ffcf4a"/></g><g class="tw" style="animation-delay:-1.6s"><circle cx="28" cy="6" r="3.5" fill="#ffcf4a"/></g>`,
	},
	{
		id: "stargazer-penguin",
		name: "Stargazer Penguin",
		working: "Swings its telescope across the sky",
		t: "translate(30 32) scale(0.5)",
		zz: "left",
		art: `<ellipse cx="-10" cy="46" rx="8" ry="4" fill="#ffb347"/><ellipse cx="10" cy="46" rx="8" ry="4" fill="#ffb347"/>
<path d="M-26 0Q-40 18 -30 30Q-24 18 -22 6Z" fill="#2b3257"/>
<ellipse cx="0" cy="8" rx="28" ry="38" fill="#343c66"/>
<ellipse cx="0" cy="18" rx="19" ry="27" fill="#f6efe4"/>
<ellipse cx="0" cy="-14" rx="16" ry="12" fill="#f6efe4"/>
<g class="eo"><circle cx="-7" cy="-15" r="3.8" fill="#1c2440"/><circle cx="7" cy="-15" r="3.8" fill="#1c2440"/><circle cx="-5.8" cy="-16.2" r="1.3" fill="#fff"/><circle cx="8.2" cy="-16.2" r="1.3" fill="#fff"/></g>
<g class="ec"><path d="M-10.5 -15q3.5 3 7 0M3.5 -15q3.5 3 7 0" stroke="#1c2440" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<path d="M-5 -8L5 -8L0 -2Z" fill="#ffb347"/>
<circle cx="-12" cy="-8" r="3" fill="#ff8fab"/><circle cx="12" cy="-8" r="3" fill="#ff8fab"/>
<g class="wv" style="transform-origin:0% 100%"><path d="M24 2Q36 0 40 -10Q30 -8 24 -6Z" fill="#2b3257"/><g transform="rotate(-35 34 -14)"><rect x="26" y="-20" width="24" height="9" rx="3" fill="#c9a8ff"/><rect x="47" y="-21.5" width="6" height="12" rx="2" fill="#8b6fe0"/></g></g>
${tw(52, -46, 0.6, "#ffcf4a")}`,
	},
	{
		id: "cloud-moon",
		name: "Cloud Moon",
		working: "The moon rocks while stars rain down",
		t: "translate(32 32) scale(0.5)",
		zz: "left",
		art: `<g class="wv" style="transform-origin:0% 100%"><path d="M12 -44A26 26 0 1 0 40 -8A21 21 0 1 1 12 -44Z" fill="#f5c451"/></g>
<path d="M-40 24Q-50 24 -50 12Q-50 0 -38 0Q-38 -18 -20 -18Q-12 -30 4 -26Q18 -22 20 -8Q34 -10 38 2Q46 4 46 14Q46 24 36 24Z" fill="#dfe6fb" stroke="#c4cfee" stroke-width="2.5" stroke-linejoin="round"/>
<path d="M-48 16Q0 30 46 16Q46 24 36 24H-40Q-48 24 -48 16Z" fill="#c4cfee"/>
<g class="eo"><circle cx="-10" cy="4" r="4" fill="#1c2440"/><circle cx="10" cy="4" r="4" fill="#1c2440"/><circle cx="-8.6" cy="2.6" r="1.4" fill="#fff"/><circle cx="11.4" cy="2.6" r="1.4" fill="#fff"/></g>
<g class="ec"><path d="M-14 4q4 3.5 8 0M6 4q4 3.5 8 0" stroke="#1c2440" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-19" cy="11" r="3.5" fill="#ff8fab"/><circle cx="19" cy="11" r="3.5" fill="#ff8fab"/>
<path d="M-4 11q4 4 8 0" stroke="#1c2440" stroke-width="2.5" fill="none" stroke-linecap="round"/>
${tw(-22, 36, 0.5, "#ffcf4a")}${tw(2, 44, 0.5, "#ffcf4a", -0.8)}${tw(24, 35, 0.5, "#ffcf4a", -1.6)}`,
	},
	{
		id: "astro-duck",
		name: "Astro Duck",
		working: "Flaps inside its helmet",
		t: "translate(32 32) scale(0.5)",
		art: `<ellipse cx="-4" cy="42" rx="7" ry="3.5" fill="#ff9f43"/><ellipse cx="14" cy="42" rx="7" ry="3.5" fill="#ff9f43"/>
<path d="M30 14L44 6L38 26Z" fill="#ffd84a"/>
<ellipse cx="4" cy="22" rx="30" ry="20" fill="#ffd84a"/>
<g class="fa" style="transform-origin:0% 0%"><path d="M4 14Q22 10 28 24Q16 32 4 24Z" fill="#f2c330"/></g>
<line x1="-6" y1="-38" x2="-6" y2="-46" stroke="#b9c3dd" stroke-width="3" stroke-linecap="round"/>
${tw(-6, -50, 0.6, "#ffcf4a")}
<circle cx="-6" cy="-10" r="22" fill="#ffd84a"/>
<path d="M-30 -6Q-42 -4 -40 2Q-34 6 -24 2Z" fill="#ff9f43"/>
<g class="eo"><circle cx="-14" cy="-14" r="3.8" fill="#3a2a10"/><circle cx="2" cy="-14" r="3.8" fill="#3a2a10"/><circle cx="-12.8" cy="-15.2" r="1.3" fill="#fff"/><circle cx="3.2" cy="-15.2" r="1.3" fill="#fff"/></g>
<g class="ec"><path d="M-17.5 -14q3.5 3 7 0M-1.5 -14q3.5 3 7 0" stroke="#3a2a10" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<circle cx="-20" cy="-4" r="3" fill="#ff8fab"/>
<circle cx="-6" cy="-10" r="28" fill="#9be7ff" fill-opacity="0.25" stroke="#b9c3dd" stroke-width="3"/>
<path d="M-26 -24Q-20 -34 -10 -36" stroke="#ffffff" stroke-width="2.5" fill="none" stroke-linecap="round" opacity="0.8"/>`,
	},
	{
		id: "meteor-rock",
		name: "Meteor Rock",
		working: "Shakes with a flaring fire trail",
		t: "translate(30 34) scale(0.5)",
		bob: "shake",
		zz: "left",
		art: `<g class="fl dim" style="transform-origin:0% 100%"><path d="M10 -20Q40 -50 58 -52Q44 -30 30 -6Z" fill="#ff9f43" opacity="0.75"/><path d="M18 -14Q40 -36 52 -38Q40 -22 30 -4Z" fill="#ffe08a"/></g>
<path d="M-34 -6Q-36 -30 -10 -34Q16 -38 30 -18Q42 4 28 24Q8 40 -16 34Q-38 26 -34 -6Z" fill="#8d7f74"/>
<path d="M-26 -18Q-18 -30 -4 -30" stroke="#a89b90" stroke-width="4" fill="none" stroke-linecap="round"/>
<circle cx="20" cy="-14" r="5" fill="#74675d"/><circle cx="-22" cy="20" r="4" fill="#74675d"/><circle cx="16" cy="22" r="3" fill="#74675d"/>
<g class="eo"><path d="M-21 -12L-8 -7M21 -12L8 -7" stroke="#2b221c" stroke-width="3.5" stroke-linecap="round"/><circle cx="-13" cy="0" r="4.5" fill="#2b221c"/><circle cx="13" cy="0" r="4.5" fill="#2b221c"/><circle cx="-11.5" cy="-1.5" r="1.5" fill="#fff"/><circle cx="14.5" cy="-1.5" r="1.5" fill="#fff"/></g>
<g class="ec"><path d="M-17 0q4 3.5 8 0M9 0q4 3.5 8 0" stroke="#2b221c" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<path d="M-6 13q6 -3 12 0" stroke="#2b221c" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "star-dino",
		name: "Star Dino",
		working: "Tail wags and its star spikes twinkle",
		t: "translate(30 32) scale(0.5)",
		art: `<g class="wv" style="transform-origin:0% 50%"><path d="M20 18Q46 22 54 4Q46 30 18 32Z" fill="#6fd3a5"/></g>
${tw(6, -34, 0.75, "#ffcf4a")}${tw(22, -18, 0.65, "#ffcf4a", -0.8)}${tw(32, 0, 0.55, "#ffcf4a", -1.6)}
<ellipse cx="-8" cy="40" rx="8" ry="4" fill="#58bb8e"/><ellipse cx="16" cy="40" rx="8" ry="4" fill="#58bb8e"/>
<ellipse cx="4" cy="20" rx="26" ry="20" fill="#6fd3a5"/>
<ellipse cx="0" cy="26" rx="15" ry="12" fill="#d8f6e6"/>
<ellipse cx="-10" cy="-14" rx="24" ry="20" fill="#6fd3a5"/>
<path d="M-14 18q-7 4 -5 10" stroke="#58bb8e" stroke-width="6" fill="none" stroke-linecap="round"/>
<g class="eo"><circle cx="-18" cy="-16" r="4" fill="#14322a"/><circle cx="-2" cy="-16" r="4" fill="#14322a"/><circle cx="-16.6" cy="-17.4" r="1.4" fill="#fff"/><circle cx="-0.6" cy="-17.4" r="1.4" fill="#fff"/></g>
<g class="ec"><path d="M-22 -16q4 3.5 8 0M-6 -16q4 3.5 8 0" stroke="#14322a" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-26" cy="-7" r="3.5" fill="#ff8fab"/><circle cx="6" cy="-7" r="3.5" fill="#ff8fab"/>
<path d="M-18 -4q8 6 16 0" stroke="#14322a" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "eclipse",
		name: "Eclipse",
		working: "Its corona spins",
		t: "translate(32 32) scale(0.5)",
		art: `<g class="sp dim"><path d="M0 -50V-41M35 -35l-6 6M50 0H41M35 35l-6 -6M0 50V41M-35 35l6 -6M-50 0H-41M-35 -35l6 6" stroke="#ffcf4a" stroke-width="5" stroke-linecap="round"/></g>
<circle r="34" fill="#ffcf4a"/>
<circle cx="4" cy="-2" r="31" fill="#2a2350"/>
<g class="eo"><circle cx="-5" cy="-4" r="4.5" fill="#fff3c4"/><circle cx="13" cy="-4" r="4.5" fill="#fff3c4"/><circle cx="-4" cy="-3" r="2" fill="#2a2350"/><circle cx="14" cy="-3" r="2" fill="#2a2350"/></g>
<g class="ec"><path d="M-9 -4q4 3.5 8 0M9 -4q4 3.5 8 0" stroke="#fff3c4" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-12" cy="6" r="3.5" fill="#ff8fab" opacity="0.7"/><circle cx="20" cy="6" r="3.5" fill="#ff8fab" opacity="0.7"/>
<path d="M0 8q4 4 8 0" stroke="#fff3c4" stroke-width="2.5" fill="none" stroke-linecap="round"/>
<circle cx="18" cy="-20" r="1.5" fill="#fff3c4"/><circle cx="-14" cy="18" r="1.2" fill="#fff3c4"/>`,
	},
	{
		id: "star-sprout",
		name: "Star Sprout",
		working: "Stem sways and the star flower pulses",
		t: "translate(32 30) scale(0.5)",
		art: `<g class="sw" style="transform-origin:50% 100%"><path d="M0 14Q-4 -6 2 -24" stroke="#5fc98a" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M0 2Q-18 -4 -20 -14Q-6 -12 0 -2Z" fill="#5fc98a"/><path d="M1 -8Q16 -14 20 -24Q6 -22 1 -12Z" fill="#4bb174"/>
<g class="pl">${st(2, -36, 1.5, "#ffcf4a")}<circle cx="2" cy="-35" r="3.5" fill="#fff3c4"/></g></g>
<path d="M-22 18H22L17 48H-17Z" fill="#e07a5f"/>
<rect x="-26" y="12" width="52" height="10" rx="4" fill="#f2927a"/>
<g class="eo"><circle cx="-8" cy="31" r="3.8" fill="#3a1a10"/><circle cx="8" cy="31" r="3.8" fill="#3a1a10"/><circle cx="-6.8" cy="29.8" r="1.3" fill="#fff"/><circle cx="9.2" cy="29.8" r="1.3" fill="#fff"/></g>
<g class="ec"><path d="M-11.5 31q3.5 3 7 0M4.5 31q3.5 3 7 0" stroke="#3a1a10" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<circle cx="-14" cy="37" r="3" fill="#ffb3a1"/><circle cx="14" cy="37" r="3" fill="#ffb3a1"/>
<path d="M-4 38q4 3 8 0" stroke="#3a1a10" stroke-width="2.2" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "comet-snail",
		name: "Comet Snail",
		working: "Spiral shell turns and antennae twitch",
		t: "translate(34 30) scale(0.5)",
		art: `<path d="M-40 38Q-48 38 -44 30L-30 24H40Q48 32 40 38Z" fill="#b48cff"/>
<g class="tc" style="transform-origin:50% 100%"><path d="M-28 -12L-34 -30M-18 -12L-14 -30" stroke="#b48cff" stroke-width="3.5" stroke-linecap="round"/><circle cx="-34" cy="-31" r="3.5" fill="#ffcf4a"/><circle cx="-14" cy="-31" r="3.5" fill="#ffcf4a"/></g>
<path d="M-36 28Q-38 -10 -24 -14Q-12 -14 -14 8L-14 26Z" fill="#b48cff"/>
<g class="sp"><circle cx="14" cy="4" r="26" fill="#f5c451"/><path d="M10 4a4 4 0 1 1 8 0a8 8 0 1 1 -16 0a12 12 0 1 1 24 0a16 16 0 1 1 -32 0" stroke="#e0a93a" stroke-width="3.5" fill="none" stroke-linecap="round"/></g>
${tw(28, -16, 0.55, "#fff3c4")}
<g class="eo"><circle cx="-29" cy="-2" r="3.5" fill="#2a1b4a"/><circle cx="-19" cy="-2" r="3.5" fill="#2a1b4a"/><circle cx="-28" cy="-3" r="1.2" fill="#fff"/><circle cx="-18" cy="-3" r="1.2" fill="#fff"/></g>
<g class="ec"><path d="M-32 -2q3 3 6 0M-22 -2q3 3 6 0" stroke="#2a1b4a" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<circle cx="-34" cy="5" r="3" fill="#ff8fab"/>
<path d="M-28 7q4 3 8 0" stroke="#2a1b4a" stroke-width="2.2" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "satellite",
		name: "Satellite",
		working: "Tilts while its beacon blinks",
		t: "translate(32 34) scale(0.5)",
		bob: "tilt",
		art: `<path d="M-28 0H-18M18 0H28" stroke="#8a96b8" stroke-width="3"/>
<rect x="-56" y="-9" width="28" height="18" rx="2" fill="#6c7bff"/><path d="M-46.7 -9v18M-37.3 -9v18M-56 0h28" stroke="#a9b8ff" stroke-width="1.5"/>
<rect x="28" y="-9" width="28" height="18" rx="2" fill="#6c7bff"/><path d="M37.3 -9v18M46.7 -9v18M28 0h28" stroke="#a9b8ff" stroke-width="1.5"/>
<line x1="0" y1="-26" x2="0" y2="-36" stroke="#8a96b8" stroke-width="3"/>
<g class="bm"><circle cx="0" cy="-39" r="4" fill="#ff6b6b"/></g>
<path d="M-11 -26Q0 -14 11 -26Z" fill="#b9c3dd"/>
<rect x="-19" y="-20" width="38" height="38" rx="11" fill="#dfe3ee" stroke="#c3c9da" stroke-width="2.5"/>
<rect x="-18" y="6" width="36" height="6" fill="#c3c9da"/>
<g class="eo"><circle cx="-7" cy="-6" r="3.6" fill="#1c2440"/><circle cx="7" cy="-6" r="3.6" fill="#1c2440"/><circle cx="-5.8" cy="-7.2" r="1.2" fill="#fff"/><circle cx="8.2" cy="-7.2" r="1.2" fill="#fff"/></g>
<g class="ec"><path d="M-10.5 -6q3.5 3 7 0M3.5 -6q3.5 3 7 0" stroke="#1c2440" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<circle cx="-12" cy="0" r="2.8" fill="#ff8fab"/><circle cx="12" cy="0" r="2.8" fill="#ff8fab"/>
<path d="M-4 1q4 3 8 0" stroke="#1c2440" stroke-width="2.2" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "moon-mochi",
		name: "Moon Mochi",
		working: "Squishes up and down",
		t: "translate(32 34) scale(0.5)",
		bob: "squish",
		art: `<path d="M-38 30Q-44 -30 0 -32Q44 -30 38 30Q0 40 -38 30Z" fill="#f6e7f0" stroke="#e7c6da" stroke-width="2.5"/>
<path d="M-38 25Q0 35 38 25Q38 31 30 33Q0 40 -30 33Q-38 31 -38 25Z" fill="#ecd0e0"/>
<path d="M-26 -16Q-20 -24 -10 -26" stroke="#ffffff" stroke-width="3.5" fill="none" stroke-linecap="round"/>
<path d="M-4 -24A7 7 0 1 0 4 -14A5.5 5.5 0 1 1 -4 -24Z" fill="#b48cff"/>
<g class="eo"><ellipse cx="-12" cy="0" rx="3.5" ry="4.5" fill="#3a2440"/><ellipse cx="12" cy="0" rx="3.5" ry="4.5" fill="#3a2440"/><circle cx="-10.8" cy="-1.5" r="1.2" fill="#fff"/><circle cx="13.2" cy="-1.5" r="1.2" fill="#fff"/></g>
<g class="ec"><path d="M-16 0q4 3.5 8 0M8 0q4 3.5 8 0" stroke="#3a2440" stroke-width="2.8" fill="none" stroke-linecap="round"/></g>
<ellipse cx="-21" cy="8" rx="5" ry="3" fill="#ffb3d1"/><ellipse cx="21" cy="8" rx="5" ry="3" fill="#ffb3d1"/>
<path d="M-5 7q2.5 3 5 0q2.5 3 5 0" stroke="#3a2440" stroke-width="2.2" fill="none" stroke-linecap="round"/>
${tw(38, -30, 0.55, "#ffcf4a")}${tw(-40, -22, 0.45, "#ffcf4a", -1.2)}`,
	},
	{
		id: "night-bear",
		name: "Night Bear",
		working: "Nightcap bobs and its moon plush pulses",
		t: "translate(30 33) scale(0.5)",
		zz: "left",
		art: `<ellipse cx="0" cy="32" rx="22" ry="16" fill="#b07a52"/>
<circle cx="-22" cy="-26" r="10" fill="#b07a52"/><circle cx="-22" cy="-26" r="5" fill="#e0b48f"/>
<circle cx="22" cy="-26" r="10" fill="#b07a52"/><circle cx="22" cy="-26" r="5" fill="#e0b48f"/>
<circle cx="0" cy="-6" r="26" fill="#b07a52"/>
<g class="wv" style="transform-origin:0% 100%"><path d="M-24 -28Q-4 -66 36 -50Q22 -46 18 -32Z" fill="#6c7bff"/><path d="M-8 -48Q4 -56 18 -52L20 -46Q6 -48 -4 -42Z" fill="#a9b8ff"/>${st(38, -50, 0.85, "#fff3c4")}</g>
<path d="M-27 -24Q0 -40 25 -30L23 -23Q0 -32 -25 -17Z" fill="#f6efe4"/>
<ellipse cx="0" cy="4" rx="11" ry="8" fill="#e0b48f"/>
<ellipse cx="0" cy="0" rx="4" ry="3" fill="#3a2410"/>
<path d="M-4 5q4 4 8 0" stroke="#3a2410" stroke-width="2" fill="none" stroke-linecap="round"/>
<g class="eo"><circle cx="-10" cy="-9" r="3.8" fill="#3a2410"/><circle cx="10" cy="-9" r="3.8" fill="#3a2410"/><circle cx="-8.8" cy="-10.2" r="1.3" fill="#fff"/><circle cx="11.2" cy="-10.2" r="1.3" fill="#fff"/></g>
<g class="ec"><path d="M-13.5 -9q3.5 3 7 0M6.5 -9q3.5 3 7 0" stroke="#3a2410" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>
<circle cx="-17" cy="2" r="3.5" fill="#ff9fb1" opacity="0.8"/><circle cx="17" cy="2" r="3.5" fill="#ff9fb1" opacity="0.8"/>
<g class="pl"><path d="M-6 20A11 11 0 1 0 8 38A9 9 0 1 1 -6 20Z" fill="#f5c451"/></g>
<circle cx="-13" cy="30" r="6" fill="#9a6844"/><circle cx="13" cy="30" r="6" fill="#9a6844"/>`,
	},
	{
		id: "star-octopus",
		name: "Star Octopus",
		working: "All its tentacles sway",
		t: "translate(32 30) scale(0.5)",
		art: `<g class="sw" style="transform-origin:50% 0%"><path d="M-22 6Q-34 24 -26 38Q-22 44 -30 47M-10 10Q-14 30 -8 46M4 10Q6 30 0 47M16 8Q20 26 14 44M26 4Q38 22 30 36Q26 42 34 45" stroke="#ff8fab" stroke-width="7" fill="none" stroke-linecap="round"/></g>
<path d="M-30 10Q-34 -40 0 -40Q34 -40 30 10Q0 18 -30 10Z" fill="#ff8fab"/>
<circle cx="18" cy="-26" r="4" fill="#ff6f96"/><circle cx="25" cy="-12" r="2.5" fill="#ff6f96"/><circle cx="-22" cy="-24" r="3" fill="#ff6f96"/>
<path d="M-20 -26Q-14 -36 -4 -37" stroke="#ffc2d3" stroke-width="3.5" fill="none" stroke-linecap="round"/>
${tw(0, -47, 0.8, "#ffcf4a")}
<g class="eo"><ellipse cx="-10" cy="-8" rx="4.5" ry="6" fill="#3a1424"/><ellipse cx="10" cy="-8" rx="4.5" ry="6" fill="#3a1424"/><circle cx="-8.5" cy="-10" r="1.6" fill="#fff"/><circle cx="11.5" cy="-10" r="1.6" fill="#fff"/></g>
<g class="ec"><path d="M-14 -8q4 3.5 8 0M6 -8q4 3.5 8 0" stroke="#3a1424" stroke-width="3" fill="none" stroke-linecap="round"/></g>
<circle cx="-19" cy="1" r="3.5" fill="#ff5c86" opacity="0.7"/><circle cx="19" cy="1" r="3.5" fill="#ff5c86" opacity="0.7"/>
<path d="M-4 2q4 4 8 0" stroke="#3a1424" stroke-width="2.5" fill="none" stroke-linecap="round"/>`,
	},
	{
		id: "moon-moth",
		name: "Moon Moth",
		working: "Wings flutter and antennae twitch",
		t: "translate(32 33) scale(0.5)",
		art: `<g class="tc" style="transform-origin:50% 100%"><path d="M-4 -30Q-10 -46 -20 -50M4 -30Q10 -46 20 -50" stroke="#6b5ca5" stroke-width="3" fill="none" stroke-linecap="round"/><circle cx="-20" cy="-50" r="3" fill="#f5c451"/><circle cx="20" cy="-50" r="3" fill="#f5c451"/></g>
<g class="fx" style="transform-origin:100% 50%"><path d="M-6 -14Q-40 -46 -52 -18Q-54 0 -8 0Z" fill="#9be7d8"/><path d="M-6 2Q-38 6 -42 26Q-32 40 -6 14Z" fill="#7fcfc0"/><path d="M-36 -28A7 7 0 1 0 -29 -16A5.5 5.5 0 1 1 -36 -28Z" fill="#f5c451"/><circle cx="-26" cy="20" r="3" fill="#fff3c4"/></g>
<g class="fx" style="transform-origin:0% 50%"><path d="M6 -14Q40 -46 52 -18Q54 0 8 0Z" fill="#9be7d8"/><path d="M6 2Q38 6 42 26Q32 40 6 14Z" fill="#7fcfc0"/><path d="M36 -28A7 7 0 1 1 29 -16A5.5 5.5 0 1 0 36 -28Z" fill="#f5c451"/><circle cx="26" cy="20" r="3" fill="#fff3c4"/></g>
<ellipse cx="0" cy="8" rx="9" ry="24" fill="#6b5ca5"/>
<path d="M-7 12h14M-7 20h14" stroke="#554889" stroke-width="2.5" stroke-linecap="round"/>
<ellipse cx="0" cy="-12" rx="13" ry="8" fill="#e8e1fb"/>
<circle cx="0" cy="-22" r="12" fill="#6b5ca5"/>
<g class="eo"><circle cx="-5" cy="-23" r="3" fill="#fff3c4"/><circle cx="5" cy="-23" r="3" fill="#fff3c4"/></g>
<g class="ec"><path d="M-8 -23q3 2.5 6 0M2 -23q3 2.5 6 0" stroke="#fff3c4" stroke-width="2.2" fill="none" stroke-linecap="round"/></g>
<path d="M-3 -17q3 2.5 6 0" stroke="#fff3c4" stroke-width="1.8" fill="none" stroke-linecap="round"/>`,
	},
];

const BOB = {
	rock: "rock 1.5s ease-in-out infinite",
	wig: "wig .9s ease-in-out infinite",
	shake: "shake .22s linear infinite",
	tilt: "tilt 1.6s ease-in-out infinite",
	squish: "squish .6s ease-in-out infinite",
};

// Only the animated parts get a fill-box origin: a group placed with a transform attribute must keep
// SVG's own 0 0 origin, or the placement shifts.
const CSS = `.bob,.eo,.ec,.sc,.fa,.fb,.fx,.wv,.sp,.pl,.fl,.bm,.sw,.tc,.tw,.hop,.pf,.zz{transform-box:fill-box;transform-origin:center}
.orbit{transform-box:view-box;transform-origin:0 0}
.eo,.ec,.zz,.dim{transition:opacity .35s}
.ec,.zz{opacity:0}
.tw{animation:tw 2.4s ease-in-out infinite}
.idle .bob{animation:float 3.2s ease-in-out infinite}
.idle .eo,.working .eo{animation:blink 4.5s infinite}
.sleeping .eo{opacity:0}.sleeping .ec,.sleeping .zz{opacity:1}.sleeping .dim{opacity:.2}
.sleeping .bob{animation:breathe 4s ease-in-out infinite}
.sleeping .zz{animation:zz 2.6s ease-out infinite}
.working .bob{animation:float 1.2s ease-in-out infinite}
.working .tw{animation-duration:.7s}
.working .fa{animation:fa .22s ease-in-out infinite}.working .fb{animation:fb .22s ease-in-out infinite}
.working .fx{animation:fx .3s ease-in-out infinite}
.working .wv{animation:wv .6s ease-in-out infinite}
.working .sp{animation:sp 3s linear infinite}
.working .pl{animation:pl .8s ease-in-out infinite}
.working .fl{animation:fl .3s ease-in-out infinite}
.working .bm{animation:bm .6s ease-in-out infinite}
.working .sw{animation:sw .9s ease-in-out infinite}
.working .tc{animation:tc 1.6s infinite}
.working .sc{animation:sc 1.8s ease-in-out infinite}
.working .hop{animation:float .5s ease-in-out infinite}
.working .pf{animation:pf 1s ease-out infinite}
.working .orbit{animation:orbit 2.4s ease-in-out infinite}
@keyframes float{50%{transform:translateY(-4px)}}
@keyframes blink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}
@keyframes breathe{50%{transform:scale(1.04)}}
@keyframes zz{0%{opacity:0;transform:translate(0,3px)}30%{opacity:1}100%{opacity:0;transform:translate(3px,-6px)}}
@keyframes tw{50%{opacity:.3;transform:scale(.7)}}
@keyframes fa{50%{transform:rotate(22deg)}}@keyframes fb{50%{transform:rotate(-22deg)}}
@keyframes fx{50%{transform:scaleX(.55)}}
@keyframes wv{0%,100%{transform:rotate(-14deg)}50%{transform:rotate(14deg)}}
@keyframes sp{to{transform:rotate(360deg)}}
@keyframes pl{50%{transform:scale(1.25)}}
@keyframes fl{0%,100%{transform:scale(1,1)}50%{transform:scale(.8,1.2)}}
@keyframes bm{50%{opacity:.5}}
@keyframes sw{0%,100%{transform:skewX(-10deg)}50%{transform:skewX(10deg)}}
@keyframes tc{0%,78%,100%{transform:rotate(0)}84%{transform:rotate(-14deg)}90%{transform:rotate(6deg)}}
@keyframes sc{0%,100%{transform:translateX(-5px)}50%{transform:translateX(5px)}}
@keyframes pf{0%{transform:scale(.4);opacity:0}30%{opacity:1}100%{transform:scale(1.15);opacity:0}}
@keyframes orbit{0%,100%{transform:rotate(-40deg)}50%{transform:rotate(30deg)}}
@keyframes rock{0%,100%{transform:rotate(5deg)}50%{transform:rotate(-5deg)}}
@keyframes wig{0%,100%{transform:rotate(-9deg)}50%{transform:rotate(9deg)}}
@keyframes shake{0%,100%{transform:translate(0,0)}25%{transform:translate(-1.5px,1px)}75%{transform:translate(1.5px,-1px)}}
@keyframes tilt{0%,100%{transform:rotate(8deg)}50%{transform:rotate(-8deg)}}
@keyframes squish{0%,100%{transform:scale(1,1)}50%{transform:scale(1.08,.9)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}`;

export const states = ["idle", "working", "sleeping"];

// Each drawing's measured bounds in the 64 box (idle, at rest), so every character is centred and
// scaled to the same visual weight. Re-measure after changing a drawing.
const BOUNDS = {
	"sleepy-moon": [10.3, 5.2, 52.7, 57.8],
	"star-kid": [7.1, 9.8, 53.2, 56],
	"moon-mech": [12.7, 6.8, 51.3, 60.5],
	"planet-pal": [4, 9.5, 60, 51.7],
	"astro-kitty": [10.8, 7.2, 53.2, 57.5],
	"comet-kid": [10.4, 8.3, 55.7, 56.2],
	"lunar-owl": [10.6, 8, 53.4, 59.5],
	"star-jelly": [14, 10, 50.1, 55],
	"moon-bunny": [9, 4, 55, 58.5],
	"night-lantern": [11.1, 8, 46, 53],
	"nebula-ghost": [10.5, 5, 53.5, 55.5],
	"star-whale": [7, 8, 58.7, 55],
	rocket: [16, 3, 49.3, 50.5],
	"moon-fox": [15, 9, 54, 55],
	"cosmic-bee": [15.6, 8.4, 48.4, 55.5],
	"moon-frog": [16, 17, 48, 54],
	"ufo-pal": [11, 12, 53, 56],
	"stargazer-penguin": [12.9, 6.6, 58.3, 57],
	"cloud-moon": [7, 10, 55, 55.6],
	"astro-duck": [11.9, 4.6, 54, 54.8],
	"meteor-rock": [12.7, 8, 59, 51.8],
	"star-dino": [13, 12, 57, 54],
	eclipse: [7, 7, 57, 57],
	"star-sprout": [19, 6, 45, 54],
	"comet-snail": [11.3, 12.8, 56, 49],
	satellite: [4, 12.5, 60, 43],
	"moon-mochi": [10.3, 16.8, 53.1, 52.3],
	"night-bear": [14, 4.6, 52.2, 57],
	"star-octopus": [16.8, 3.3, 49, 53.5],
	"moon-moth": [6, 6.5, 58, 49],
};

/** Centres a drawing and scales its longer side towards 52 units (within limits, so none balloons). */
function fit(id) {
	const b = BOUNDS[id];
	if (!b) return "";
	const [x0, y0, x1, y1] = b;
	const f = Math.min(1.3, Math.max(0.85, 52 / Math.max(x1 - x0, y1 - y0)));
	const r = (n) => +n.toFixed(2);
	return `translate(32 32) scale(${r(f)}) translate(${r(-(x0 + x1) / 2)} ${r(-(y0 + y1) / 2)})`;
}

function zz(spot) {
	const [a, b] = spot === "left" ? [[8, 12], [2, 5]] : [[52, 12], [59, 5]];
	return `<g class="zz" fill="#a9b8ff" font-family="system-ui,sans-serif" font-weight="600"><text x="${a[0]}" y="${a[1]}" font-size="10">z</text><text x="${b[0]}" y="${b[1]}" font-size="7">z</text></g>`;
}

export function svg(c, state) {
	const bob = c.bob ? `\n.working .bob{animation:${BOB[c.bob]}}` : "";
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" class="${state}" role="img" aria-label="${c.name}">
<style>${CSS}${bob}</style>
<defs><path id="S" d="${STAR}" stroke-linejoin="round"/></defs>
<g transform="${fit(c.id)}"><g transform="${c.t}"><g class="bob">
${c.art}
</g></g></g>
${zz(c.zz)}
</svg>
`;
}

function preview() {
	const rows = cast
		.map(
			(c, i) => `<tr><td>${i + 1}</td><td>${c.name}<br><small>${c.working}</small></td>${states
				.map(
					(s) =>
						`<td><img src="${c.id}/${s}.svg" width="64" height="64" alt="${c.name}, ${s}"><img src="${c.id}/${s}.svg" width="24" height="24" alt=""></td>`,
				)
				.join("")}</tr>`,
		)
		.join("\n");
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent avatars</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;background:#101010;color:#eee}body.light{background:#fff;color:#111}table{border-collapse:collapse}td{padding:8px 12px;border-bottom:1px solid #8884;vertical-align:middle}img{vertical-align:middle;margin-right:8px}small{opacity:.6}button{font:inherit;margin-bottom:16px}</style></head>
<body><button type="button" onclick="document.body.classList.toggle('light')">Toggle background</button>
<table><thead><tr><th>#</th><th>Character</th>${states.map((s) => `<th>${s}</th>`).join("")}</tr></thead><tbody>
${rows}
</tbody></table></body></html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	for (const c of cast) {
		rmSync(join(OUT, c.id), { recursive: true, force: true });
		mkdirSync(join(OUT, c.id), { recursive: true });
		for (const s of states) writeFileSync(join(OUT, c.id, `${s}.svg`), svg(c, s));
	}
	const manifest = cast.map((c, i) => ({
		n: i + 1,
		id: c.id,
		name: c.name,
		working: c.working,
	}));
	writeFileSync(
		join(OUT, "manifest.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
	writeFileSync(join(OUT, "preview.html"), preview());
	console.log(`${cast.length} characters, ${cast.length * states.length} files`);
}

export { cast };
