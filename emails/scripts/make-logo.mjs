// Renders the Orbit logo to the PNGs the emails show (Gmail and Outlook show no SVG, and most
// inboxes would not load Plus Jakarta Sans for live type). Geometry is logoFrame(p) from the
// Oryxa Website Language design system: p = 0 is the mark (collapsed), p = 1 the wordmark.
// Usage, from emails/: node scripts/make-logo.mjs <Plus Jakarta Sans 700 .ttf, from Google Fonts>
// Playwright is not a dependency here: it is the one preinstalled where the script is run.
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");

import { readFileSync } from "node:fs";

const ttf = process.argv[2];
if (!ttf) throw new Error("usage: node scripts/make-logo.mjs <PlusJakartaSans-700.ttf>");
const face = `@font-face{font-family:"Plus Jakarta Sans";font-weight:700;src:url(data:font/ttf;base64,${readFileSync(ttf).toString("base64")})}`;
const out = new URL("../../web/public/email/", import.meta.url).pathname;
const ink = { night: "#eef0fa", light: "#04050f" }; // pale on night, brand-space on light; never navy
const gold = "#d98e62";

const mark = (c) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="4.1 10.3 125 125"><defs><mask id="g" maskUnits="userSpaceOnUse" x="0" y="0" width="140" height="150"><rect width="140" height="150" fill="#fff"/><circle cx="103.56" cy="103.81" r="31" fill="#000"/></mask></defs><circle cx="66.6" cy="72.8" r="48.25" fill="none" stroke="${c}" stroke-width="28.5" mask="url(#g)"/><rect x="87.31" y="87.56" width="32.5" height="32.5" fill="${gold}"/></svg>`;

const letters = [
  ["r", 59.7],
  ["y", 91.59],
  ["x", 144.65],
  ["a", 193.97],
];
const wordmark = (c) =>
  `<svg xmlns="http://www.w3.org/2000/svg" id="w" viewBox="0 0 290 150"><circle cx="32.6" cy="72.8" r="22" fill="none" stroke="${c}" stroke-width="13"/><g fill="${c}" font-family="Plus Jakarta Sans" font-weight="700" font-size="100">${letters.map(([l, x]) => `<text x="${x + 7}" y="100">${l}</text>`).join("")}</g><rect x="259.5" y="80" width="20" height="20" fill="${gold}"/></svg>`;

// Three times the size each is shown at: the mark 32px square, the wordmark 20px tall.
const jobs = [
  ...Object.entries(ink).map(([f, c]) => ({
    name: `oryxa-mark-${f}.png`,
    svg: mark(c),
    height: 96,
  })),
  ...Object.entries(ink).map(([f, c]) => ({
    name: `oryxa-wordmark-${f}.png`,
    svg: wordmark(c),
    height: 60,
  })),
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const j of jobs) {
  await page.setContent(`<style>${face}</style><body style="margin:0">${j.svg}</body>`);
  await page.evaluate(() => document.fonts.load("700 100px 'Plus Jakarta Sans'"));
  const ok = await page.evaluate(() => document.fonts.check("700 100px 'Plus Jakarta Sans'"));
  if (!ok) throw new Error("Plus Jakarta Sans did not load");
  // Crop to the ink: the ring's left and top edges, the square's right edge, the "y"'s tail.
  await page.evaluate((h) => {
    const svg = document.querySelector("svg");
    if (svg.id === "w") {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = "700 100px 'Plus Jakarta Sans'";
      const tail = 100 + ctx.measureText("y").actualBoundingBoxDescent;
      svg.setAttribute("viewBox", `4.1 44.3 ${279.5 - 4.1} ${tail - 44.3}`);
    }
    const [, , w, hh] = svg.getAttribute("viewBox").split(" ").map(Number);
    svg.setAttribute("height", h);
    svg.setAttribute("width", Math.round((h * w) / hh));
  }, j.height);
  await page.locator("svg").screenshot({ path: out + j.name, omitBackground: true });
  console.log(j.name);
}
await browser.close();
