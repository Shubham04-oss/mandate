# Finish: type, colour and component spec for the web app

The web app follows the Finish section of the Oryxa Website Language (hairline rings, lift by
lightness, three inks, short motion on named properties). This spec turns it into tokens and
per-component rules, so that every surface is drawn from one small set of choices. It replaces the
26 font sizes, 6 icon sizes, 4 count-badge recipes and loosely named colour roles in use today.

The tokens live in `web/src/styles.css`. Each rule below names the class to write. Anything not
listed here is not part of the system: if a component needs a value that this file doesn't have,
add it here first.

**Dark only (ORY-318, 2026-12-08).** The light theme, its switch and the `.light` class are gone.
The Light columns below are kept as a record only; nothing reads them.

References, measured or read on 2026-12-01: Linear's shipped CSS (text tokens 12/13/14/15 with
titles at 590, four inks, `ease-out-quad` = our `ease-finish`, no shadows on dark, radii
4/6/8/12/16/24), the 2024 and March 2026 Linear redesign notes (colour only where status lives,
dimmer chrome, fewer dividers), Vercel Geist typography (copy and label 12/13/14, Strong = weight
550 plus a step up in ink) and materials (edges as 1px shadow rings, layered faint shadows on
overlays), Radix Colors (each colour role is a set of steps with one job each), Apple HIG (a
separate value per theme for every system colour; macOS body is 13), and WCAG 2.2 (4.5:1 for text,
3:1 for marks and rings).

## 1. Type

### UI scale (four steps)

| Class | Size / line | Role | Used for |
|---|---|---|---|
| `text-meta` | 12 / 16 | meta | timestamps, captions, counts, section labels, table head, pills, code-strip labels, tooltips, hints |
| `text-ui` | 13 / 18 | UI and label (the body default) | nav rows, buttons, inputs, menus, tabs, tool and activity lines, list titles, settings descriptions, tables, inline errors |
| `text-body` | 14 / 20 | emphasis | header title, card and dialog body, detail-pane body, empty-state title |
| `text-read` | 15 / 24 | reading | agent replies, the user bubble, the composer, the Document panel body, Markdown h2–h4 |

All four steps use tracking 0. `body` is `text-ui`. Never write `text-[Npx]`.

### Display steps (page headings only)

| Class | Size / line | Weight | Tracking | Used for |
|---|---|---|---|---|
| `text-title` | 18 / 24 | 600 | -0.01em | page title, dialog title, detail-pane title, Markdown h1 |
| `text-display` | 22 / 28 | 600 | -0.015em | settings section h2, agent index heading |
| `text-hero` | 28 / 34 | 600 | -0.02em | Home greeting, sign-in h1 |

Negative tracking is used only at 18px and up.

### Micro (glyphs only)

`text-micro` is 11 / 12, weight 600. It is only for numbers in count badges and the initials in
avatars and monograms, never for words. Always pair it with `tabular-nums`.

### Tailwind names

`text-xs`, `text-sm`, `text-base` and `text-lg` are re-pointed to 12/16, 13/18, 14/20 and 15/24 so
that the shadcn primitives land on the scale. App code writes the role names (`text-meta`,
`text-ui`, `text-body`, `text-read`) and never `text-xs`…`text-lg` or `text-xl` and up.

### Mapping from today's sizes

- 8, 9, 9.5, 10, 10.5px: `text-micro` if it is a count or initial; otherwise `text-meta`
- 11, 11.5px: `text-meta`
- 12, 12.5px: `text-meta` for meta, captions and hints; `text-ui` for row titles, labels and buttons
- 13, 13.5px: `text-ui`
- 14, 14.5px: `text-body`, except the composer, replies, the bubble and the document body, which are `text-read`
- 15, 16px: `text-read` (as a heading: `text-read font-semibold`), except header titles, which are `text-body`
- 17 to 20px: `text-title`
- 22, 24px: `text-display`
- 26 to 30px: `text-hero`
- The wordmark (`brand/logo.tsx`, the rail wordmark) is brand and keeps its size.
- Inputs and the composer add `max-md:text-[16px]`, the one allowed arbitrary size, so iOS Safari
  doesn't zoom on focus.

### Weights

- 400: body and nav labels at rest.
- 550 `font-label`: labels, row titles, buttons, table head, tabs, pills, badges.
- 600 `font-semibold`: display steps and in-text headings only.
- `font-bold` (700): the wordmark only.
- A selected, active or hovered row never changes weight, because the label would reflow. It
  changes fill and ink.

### Three inks

| Ink | Class | Dark | Light | Used for |
|---|---|---|---|---|
| ink | `text-foreground` | #f2f2f2 | #111111 | titles, values, the selected row, reading text |
| ink-2 | `text-soft-foreground` | #c4c4c4 (was #a8a8a8) | #57534e | nav labels at rest, secondary labels, descriptions, table head |
| ink-3 | `text-muted-foreground` | #8c8c8c (was #999999) | #6f6a66 | meta, times, placeholders, icons at rest, section labels, list markers |

ink-3 is 5.9:1 on `--base`, 5.6:1 on `--canvas` and 4.6:1 on `--raised` in dark mode, so it passes
AA everywhere. Hierarchy comes from the inks first, then weight, and size last.

- Faint ink (`text-faint-foreground`, `--text-faint`) is #828288 (5.50:1 on base, 4.94:1 on
  overlay), and never sits on the lit sidebar top.
- No `dark:` raw hex (`dark:text-[#…]`, `dark:hover:text-[#…]`, `dark:placeholder:text-[#…]`): meta,
  times and placeholders are `text-meta text-muted-foreground tabular-nums`.

### Figures, code, wrapping

- `tabular-nums` on every time, countdown, count, badge and numeric table cell.
- Times never sit inside a `truncate`: the time is its own `flex-none` span beside the truncated text.
- Inline code: `rounded-xs bg-hover px-1.5 py-px font-mono text-[12px] leading-none shadow-hair`
  (the second allowed arbitrary size: mono sits one step under the text around it).
- Code blocks: `font-mono text-ui leading-5` (13/20).
- Headings use `text-balance`; reply paragraphs use `text-pretty`; replies and bubbles keep
  `[overflow-wrap:anywhere]`.
- Single-line labels: `truncate` inside a `min-w-0` flex child. Descriptions: `line-clamp-2`.
- No uppercase small labels, and no positive tracking anywhere (`tracking-wide`/`widest` are banned).

## 2. Icons

There are two sizes, both at the current stroke (1.8).

- **18** for an icon that stands on its own or leads a nav row: rail rows (expanded and collapsed),
  icon-only header and toolbar buttons (`Button size="icon"` and `"icon-lg"`), the composer's send
  and attach buttons, dialog close, and StatusMarks that lead a two-line list row (approvals,
  requests, RowItem).
- **14** for an icon beside 12–13px text: tool lines, thinking line, activity timeline, tab-strip
  marks and close glyphs, chevrons, menu items, buttons with a label, pills, code-strip copy,
  document card, tray links, sources line, and settings row glyphs inside a tile.
- Display illustrations (empty states, 24 and up) are exempt.
- 11, 12, 13, 15, 16, 17 and 20 are retired. Tailwind: `size-[18px]` and `size-3.5`.

## 3. Colour roles

There are four roles. Each has the same six versions, and every version has its own value per theme.

| Version | Token / class | Job |
|---|---|---|
| solid | `--{role}-solid` / `bg-{role}-solid` | badges, buttons, dots |
| hover | `--{role}-hover` / `hover:bg-{role}-hover` | hover of the solid (lighter on dark, darker on light) |
| ink | `--{role}-ink` / `text-{role}-ink` | text and icons on the solid |
| text | `--{role}-text` / `text-{role}-text` | status marks and coloured text on base, canvas and raised (≥4.5:1) |
| soft | `--{role}-soft` / `bg-{role}-soft` | tinted fill behind a tile, chip, pill or notice |
| hair | `--{role}-hair` / `shadow-ring-{role}` | the 0.5px inset ring on a soft fill |

| Role | Version | Dark | Light | Notes |
|---|---|---|---|---|
| sea (the agent) | solid | #a9c1ea | #3d6aa8 | |
| | hover | #bcd0f0 | #345c93 | |
| | ink | #0a0a0a | #fafaf9 | light 5.3:1 |
| | text | #a9c1ea | #2f4c6e | 10.4:1 dark, 8.4:1 light |
| | soft | #1f2835 | #e8eef9 | merges sky-soft and sea-soft |
| | hair | color-mix(in oklch, #a9c1ea 28%, transparent) | rgb(47 76 110 / 0.22) | |
| gold (needs you) | solid | #d98e62 | #d98e62 | dark 7.25:1 as a mark; in light it is a fill only |
| | hover | #e3a07a | #c97c50 | |
| | ink | #111111 | #111111 | 7.2:1 on the solid |
| | text | #d98e62 | #a85a2c | light 4.8:1; this is the needs-you mark colour; never body text |
| | soft | #3a2b21 | #fbe6da | text on it is `text-foreground` |
| | hair | color-mix(in oklch, #d98e62 45%, transparent) | rgb(168 90 44 / 0.28) | |
| ok (done) | solid | #2f7d4e | #237a52 | was #3f9d63: white failed at 3.4:1 |
| | hover | #3f9d63 | #1d6a47 | |
| | ink | #fafaf9 | #fafaf9 | 4.9:1 dark, 5.2:1 light |
| | text | #9fdcb8 | #237a52 | |
| | soft | #1f3329 | #e9f7f0 | |
| | hair | color-mix(in oklch, #9fdcb8 24%, transparent) | rgb(35 122 82 / 0.24) | |
| danger | solid | #c2413c | #c2413c | was #d4544f: white failed at 4.05:1 |
| | hover | #d4544f | #a9352f | |
| | ink | #fafaf9 | #fafaf9 | about 5:1 |
| | text | #ef7a75 | #b4342f | 7.0:1 dark, 5.8:1 light |
| | soft | #35191a | #fbe9e8 | new; replaces `bg-destructive/15` |
| | hair | color-mix(in oklch, #ef7a75 30%, transparent) | rgb(180 52 47 / 0.24) | |

Rules:

- Colour is spent only on status. Chrome, headings and hierarchy stay in the three inks. Rows take
  only the neutral hover fill, never a role fill.
- StatusMark tones: working and info `text-sea-text`, needs-you `text-gold-text`, done
  `text-ok-text`, failed and error `text-danger-text`, idle and lost `text-muted-foreground`. Each
  mark keeps its own sign, so colour is never the only cue.
- Error text and icons: always `text-danger-text`, never `text-destructive`. The solid is for fills.
- Text on a solid: always `text-{role}-ink`, never `text-white` or `text-[#111111]`.
- Legacy names (`--ok-fill`, `--ok-text`, `--danger-text`, `--gold-deep`, `--gold`, `--sky-soft`,
  `--sea`, and the classes `bg-ok`, `text-ok-foreground`, `text-danger-foreground`, `bg-gold-deep`,
  `bg-sky-soft`, `text-sea`, `bg-destructive`) stay as aliases for one release, so that work in
  flight keeps building. New code uses the role names. `--warn` is removed (0 uses).
- `--danger` (shadcn `destructive`, the invalid-field ring) is `#c2413c` in both themes.

Scenes (auth pictures, preview): `--on-scene` #f2f2f2, `--on-scene-soft` #c9d6e6, `--scene-scrim`
rgb(10 18 30 / 0.55), as `text-on-scene`, `text-on-scene-soft` and `bg-scene-scrim`. Nothing is pure
white or pure black.

## 4. Surfaces, edges, depth

### Ladder

Opaque surfaces: `--base` #0a0a0a (sidebars, header, composer, tables, code), `--canvas` #101010
(the page), `--raised` #242424 (cards), and the new `--overlay` #2a2a2a (light #ffffff) for menus,
popovers, hover cards, tooltips, toasts and dialogs. `--popover` points at `--overlay`.

### States

- On `base` and `canvas` (sidebars, page lists), use the opaque `bg-hover`, `bg-selected` and
  `bg-active`.
- On `raised` and `overlay` (menu items, items inside cards), use the translucent
  `bg-state-hover`, `bg-state-selected` and `bg-state-active`: rgb(255 255 255 / 0.04, 0.07, 0.10),
  and in light rgb(26 20 15 / 0.04, 0.06, 0.09). Today `--hover` #1d1d1d is darker than raised,
  so it darkens a card on hover and menu focus is invisible.

### Edges

- `shadow-hair`: `inset 0 0 0 0.5px var(--hair)`, for pills, chips, inline code and wells.
- `shadow-ring`: the hair plus `0 0 0 1px var(--edge-out)`, for anything raised or contained
  (cards, bubbles, tiles, code blocks, document card).
- `shadow-ring-strong`: `inset 0 0 0 0.5px var(--border-strong), 0 0 0 1px var(--edge-out)`, for
  hover, open and selected. It replaces every hand-written copy.
- `shadow-ring-{sea|gold|ok|danger}`: `inset 0 0 0 0.5px var(--{role}-hair)`, on role soft fills.
- 1px lines (`border-border`, i.e. `--border-quiet`) are only for dividers, table rows and the
  header or panel bottom edge.
- A checked choice keeps `shadow-[inset_0_0_0_1.5px_var(--text)]`.
- Inputs keep `shadow-field` and `shadow-field-focus`; invalid uses `shadow-field-invalid`.
- Focus: `--ring` is `--text-soft` (ring/50 is 3.56:1, ring/60 is 4.70:1). The recipe for a control
  that draws its own focus is `outline-none focus-visible:ring-2 focus-visible:ring-ring/60`; no
  role-coloured rings (a destructive button keeps the neutral ring).

### Depth

- Dark lifts by lightness and the edge ring. Dark `--lift-3` becomes transparent, so card hover is
  `bg-state-hover` plus `shadow-ring-strong`.
- `--lift-overlay`: rgb(0 0 0 / 0.40) dark, rgb(26 20 15 / 0.08) light. It is used only by:
  - `shadow-overlay`: `inset 0 0 0 0.5px var(--hair), 0 0 0 1px var(--edge-out), 0 1px 1px var(--lift-1), 0 4px 8px -4px var(--lift-2), 0 16px 24px -8px var(--lift-overlay)` (menus, popovers, hover cards, tooltips, toasts)
  - `shadow-dialog`: the same, with the last layer at `0 24px 32px -8px`
- Resting buttons keep `shadow-press`; cards keep `shadow-card`.
- `rim` is only for outermost page containers (approval and request detail, settings groups).
  In-chat cards use `shadow-ring` or `shadow-card`.
- `rim-glass` is `saturate(180%) blur(20px)`, and its long shadow becomes the `shadow-overlay` layers.
- `.glass-fill` is `color-mix(in srgb, var(--overlay) 72%, transparent)` (the header glass, Home sheet).

### Radii

The steps are 4 / 8 / 12 / 16 / 20 / 24 and full:

| Class | Value | Used for |
|---|---|---|
| `rounded-xs` | 4 | inline code, kbd, tooltip stem |
| `rounded-item` | 8 | menu items, nav rows, 24px tiles (6 on initial tiles is `rounded-[6px]`, the one sanctioned exception), copy buttons, tab-strip inset hover |
| `rounded-row` | 12 | list rows, small cards, code block, table wrapper, quote, document card |
| `rounded-section` | 16 | in-chat confirmation, wells, live view, settings option cards |
| `rounded-card` | 20 | the user bubble, hover card, toast, tray, menus with `rim-glass` (16 visible) |
| `rounded-window` | 24 | dialogs, panels, settings dialog |
| `rounded-full` | | pills, buttons, composer, segmented controls, avatars |

- `rim` and `rim-glass` add 4px, so the class radius is the visible radius plus 4.
- Nested corners: inner radius = outer visible radius minus padding.
- Tailwind's `rounded-sm/md/lg/xl/2xl/3xl` are re-pointed to 8/12/16/20/24/24. App code uses the
  role names above. `rounded-[N]` is banned except `rounded-[6px]` on initial tiles.

## 5. Motion

- 100–160ms, `ease-finish`, on named properties only. Never `transition-all`, `duration-200` or
  `ease-out`.
- Rows and fills: `transition-[background-color] duration-140 ease-finish`, or
  `transition-[background-color,color]` where the ink changes too.
- Chevrons: `transition-transform duration-120 ease-finish`.
- Overlays enter `duration-120` from `fade-in-0 zoom-in-97`, with no slide, and
  `origin-(--transform-origin)` when anchored. They exit at `data-closed:duration-100`.
- The sidebar swaps instantly between Sidebar and SidebarStrip (Cmd/Ctrl B). Widths never animate.
- Tray: `transition-[grid-template-rows,opacity,scale] duration-160 ease-finish`, `scale-[0.97]` when closed.
- Toggles: knob `transition-[translate,background-color] duration-140 ease-finish`. Tailwind 4
  moves it with `translate`, so naming `transform` leaves it static.
- Press: buttons keep `active:translate-y-px`; preset and choice cards use `active:scale-[0.98]`
  with `scale` in their transition list. Nothing disabled moves.
- No motion on keyboard-opened surfaces (the Cmd/Ctrl K palette: `DialogContent instant`, i.e.
  `animate-none`) or between neighbouring tooltips (`data-instant:animate-none`). Tooltip provider
  `delay={400}`.
- Right pane: enters `animate-in fade-in-0 slide-in-from-right-2 duration-160 ease-finish`, closes
  instantly.
- Content swaps inside a surface (panel tabs, the Home card, an opened section): keyed
  `animate-in fade-in-0 duration-120 ease-finish`, and an opened section may add
  `slide-in-from-top-1`. No exit.
- Leaving rows: a decided row holds its slot with its outcome line until the pointer leaves the
  list, then `transition-[grid-template-rows,opacity] duration-160 ease-finish` to
  `grid-rows-[0fr] opacity-0`, `inert`.
- Loading: skeletons `delay-300 fill-mode-backwards`, then `fade-in-0 duration-120`, drawn at the
  loaded row's height.
- Characters: idle and sleeping drawings under 48px are still (`svg.still`). Only working drawings
  and hero sizes move.
- Hover transforms (`lift-icon`) only inside `@media (hover: hover) and (pointer: fine)`.
- Reduced motion: travel and scale off, opacity kept. Overlays still fade at 120ms.
- Painted scenes fade in once decoded: `transition-opacity duration-160 ease-finish` on the picture
  layer, never on `background-image`.
- Floating controls that come and go with scroll position stay mounted:
  `transition-[opacity,scale] duration-120 ease-finish`, hidden with `opacity-0 scale-[0.97] inert`.

## 6. Components

### Shared recipes (class strings to write inline)

- **Pill** `inline-flex h-[22px] items-center gap-1 rounded-full px-2 text-meta font-label leading-none tabular-nums [&>svg]:size-3.5`, with tones:
  - neutral `bg-state-selected text-soft-foreground shadow-hair`
  - agent `bg-sea-soft text-sea-text shadow-ring-sea`
  - needs you `bg-gold-soft text-foreground shadow-ring-gold`
  - done `bg-ok-soft text-ok-text shadow-ring-ok`
  - danger `bg-danger-soft text-danger-text shadow-ring-danger`
  - small size: `h-[18px] px-1.5`
- **Needs you, no badge (ORY-319, 2026-12-08).** No dots, pills or counts mark attention: not on
  icons, tabs, menu rows, section headings or the sidebar. What waits on the person turns its own
  label or icon `text-gold-text`, with a `sr-only` ", needs you" for screen readers. A picture
  with no label (a space, a DM in the rail) gets `outline outline-[1.5px] outline-gold-solid
  outline-offset-[1.5px]`. A heading may carry the word `NeedsYouWord` ("Needs you", `text-meta
  text-gold-text`). Unread is a bold name, nothing more. Status pills on rows stay: they state a
  status, they don't call for attention.
- **Initial tile** (org, workspace, header menu): `grid size-6 place-items-center rounded-[6px] bg-selected text-meta font-label text-foreground shadow-ring`.
- **Monogram** (sources, timeline): `grid size-4 place-items-center rounded-full bg-selected text-micro text-soft-foreground shadow-hair` (in a stack: `size-5`, ring `shadow-[0_0_0_1.5px_var(--canvas)]`).
- **Inline error**: `m-0 text-ui text-danger-text`.
- **Segmented control**: well `inline-flex rounded-full bg-state-hover p-[3px] shadow-hair`; segment `h-7 rounded-full px-3 text-ui font-label text-muted-foreground hover:text-foreground transition-[background-color,color,box-shadow] duration-140 ease-finish`; selected `bg-raised text-foreground shadow-raised`.
- **Row title / meta**: title `truncate text-ui font-label text-foreground`; meta `text-meta text-muted-foreground tabular-nums`; `gap-0.5` between them.

### Left sidebar

- Frame: `w-12` / `w-56`, `transition-[width] duration-160 ease-finish`.
- Row (RailButton): `h-8 gap-2 px-3 rounded-item text-ui font-normal text-soft-foreground`, icon 18
  in `text-muted-foreground`, list `gap-0.5`. Hover `bg-hover`. Active and pressed:
  `bg-selected text-foreground [&_svg]:text-foreground`, with no `font-semibold` and no
  `shadow-raised`. Press `active:bg-active`. Motion `transition-[background-color,color] duration-120 ease-finish`.
- Section labels: `h-6 px-3 mt-3 text-meta text-muted-foreground`.
- Groups are separated by space, with one divider above the footer group (`mx-3 my-2 h-px bg-border`).
- Org and account rows are `h-8 rounded-item`, using the initial tile or `PersonAvatar` at `size-6`.
- Shortcut hint: `text-meta text-muted-foreground tabular-nums`.
- Needs you: the row label in gold (see "Needs you, no badge"); no count.

### Right sidebar (Tools)

- Same row spec as the left.
- The "Tools" heading is a section label (`text-meta text-muted-foreground`), not a semibold full-ink title.
- App tiles use AppLogo at 18.
- The Activity disclosure uses the timeline below.

### Activity timeline (right sidebar and expanded tool runs)

- Row: `flex h-6 min-w-0 items-center gap-2 text-ui text-muted-foreground`.
- Node: `grid size-4 flex-none place-items-center`. A done dot is `size-1.5 rounded-full
  bg-border-strong`; a working or failed node is StatusMark 14; a source is the monogram.
- Connector (keep exactly): `ml-[7.5px] h-2 w-px bg-border`, between rows, centred under the 16px
  node. It is never dotted, coloured or thicker.
- Group title: `pl-6 text-meta font-label text-muted-foreground`, count `tabular-nums`. "N more"
  is `text-meta`.
- Names (pages, apps): `font-normal text-soft-foreground`. Nothing moves on hover except ink.

### Header and panel tab strip

- Header: `h-12 bg-background`.
- One title style for the page title, the chat Switcher and the Apps panel label:
  `text-body font-label text-foreground`.
- Switcher trigger: `h-8 px-2.5 rounded-item hover:bg-hover`.
- Meta next to the title: `text-meta text-muted-foreground tabular-nums`.
- Icon buttons: `size-8 rounded-full text-muted-foreground hover:bg-hover hover:text-foreground
  aria-expanded:bg-selected aria-expanded:text-foreground`, icon 18.
- Tabs: `h-8 min-w-[120px] w-[180px] pl-3 pr-1 gap-2 text-ui font-label`, with marks and icons at 14.
  - The front tab is `bg-canvas text-foreground rounded-t-[10px]` (a Chrome-shape exception) with
    concave 10px shoulders drawn in `--canvas`.
  - Inactive tabs are `text-muted-foreground`; on hover they become `text-soft-foreground` with an
    inset `bg-hover rounded-item` from `inset-y-1`.
  - Inactive tabs next to each other are split by a `w-px h-4 bg-border` separator, hidden beside
    the front tab and on hover.
  - Close: `size-6 rounded-full`, icon 14, `opacity-0 group-hover:opacity-100`; it is always shown
    on the front tab and on `pointer:coarse`.
  - Close-all: `size-8 self-center`, icon 18.
  - Motion: `transition-[background-color,color] duration-120 ease-finish`.

### Needs-you tray

- `rim-glass rounded-card w-[380px]`, with tray motion as in section 5.
- Heading row: `h-8 text-ui font-label`.
- Items: row title and meta recipes, with `formatTime` and `timeLeft` in `tabular-nums`.
- Rows are divided by `border-t border-border`.
- Footer links: `text-meta`, chevrons 14.
- Bell: icon 18, gold while something waits; no badge.

### Composer

- Form: `min-h-14 rounded-full bg-background py-[7px] pr-[7px] pl-5 shadow-card
  focus-within:shadow-composer-focus`.
- `--shadow-composer-focus` is `inset 0 0 0 1px var(--text-muted), 0 8px 24px -12px var(--glass-shade)`
  (a 1px line at 3:1, so the focused composer reads without a ring).
- Textarea: `text-read leading-6 py-2 max-md:text-[16px] placeholder:text-muted-foreground`.
- Send: `size-[42px] rounded-full`, icon 18, `transition-[background-color,opacity] duration-120 ease-finish`.

### Messages and Markdown parts

- Reply: `text-read` with gap-3 (12px) between paragraphs and `text-pretty`.
- User bubble: `max-w-[76%] rounded-card bg-selected px-4 py-2 text-read shadow-hair`.
- Markdown headings:
  - h1: `text-title mt-2`
  - h2: `text-read font-semibold mt-2`
  - h3 and h4: `text-read font-label`
- Lists: markers in `text-muted-foreground`.
- Table:
  - wrapper: `rounded-row bg-background shadow-ring overflow-x-auto` (no `rim`)
  - table: `text-ui`
  - th: `px-3 py-2 text-meta font-label text-soft-foreground bg-hover border-b border-border`
  - td: `px-3 py-2 border-b border-border`
  - numeric td: `tabular-nums text-right`
- Code block:
  - block: `rounded-row bg-background shadow-ring`
  - strip: `h-8 pl-3 pr-1 border-b border-border text-meta font-label text-muted-foreground`
  - copy button: `h-6 rounded-item px-2 text-meta`, icon 14
  - pre: `px-3 py-3 text-ui leading-5 font-mono`
- Inline code: see section 1.
- Blockquote: `rounded-row bg-state-hover px-4 py-3 text-soft-foreground shadow-hair`.

### Tool line, steps, thinking (one grammar)

- Line: `flex h-5 items-center gap-2 text-ui text-muted-foreground`. The label is
  `text-soft-foreground`; the note after it is `text-ui text-muted-foreground`.
- Slot: `grid size-4 place-items-center` holding StatusMark 14. The thinking doodle is 16 in the
  same slot.
- Steps pill: the small pill, neutral tone, with a chevron 14.
- An expanded run uses the timeline connector, not `border-l`.
- Argument rows: `grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui`, keys `text-muted-foreground`.

### Cards in chat

- Confirmation: `rounded-section bg-raised px-4 py-3 shadow-card flex flex-col gap-3`.
  - Header: slot `size-5`, StatusMark at 18 in the needs-you tone; title `text-body font-label`;
    meta `text-meta text-muted-foreground tabular-nums`.
  - Body: `pl-7`.
- Document card: `h-8 w-full max-w-[420px] rounded-row bg-background px-3 gap-2 text-ui shadow-ring
  hover:bg-state-hover transition-[background-color] duration-140 ease-finish`, both icons 14 in ink-3.
- Sources line: `h-5 gap-2 text-ui text-muted-foreground`, monogram stack, chevron 14.

### Lists and rows (approvals, requests, RowItem, chat list)

- Two-line row: `min-h-13 rounded-row px-3 py-2 gap-3`, with a StatusMark 18 lead, and the row
  title and meta recipes. Hover `hover:bg-hover transition-[background-color] duration-140 ease-finish`.
- Selected row: `bg-raised shadow-raised`, title `text-foreground`, with no weight change.
- Single-line row (chat list): `h-9 rounded-row px-3 gap-3 text-ui`.
- Group header: `text-meta font-label text-muted-foreground`.
- Status pill: the Pill.
- Tabs: the segmented control, with no count.
- Detail pane: title `text-title`, section headings `text-meta font-label text-muted-foreground`,
  body `text-body`.

### Settings rows

- Section h2: `text-display`. h3: `text-read font-semibold`.
- Description: `text-ui text-soft-foreground`. Hint: `text-meta text-muted-foreground`.
- Label: `text-ui font-label`.
- Containers: `rounded-section shadow-ring` (wells) or `rounded-row shadow-ring` (option cards).
- Role tiles: `bg-{role}-soft shadow-ring-{role}`, glyph `text-sea-text` for sea and
  `text-foreground` for gold.
- Inline `<b>` and `font-semibold` spans for emphasis become `font-label text-foreground`.
- App logo tile:
  - face: `--tile-face`, a linear-gradient from #fafaf9 to #ececef
  - shadow: `--shadow-app-tile` = `inset 0 0 0 0.5px rgb(26 20 15 / 0.10), inset 0 1px 0 rgb(255 255 255 / 0.9), 0 0 0 1px var(--edge-out), 0 1px 2px var(--press-1)`
  - glyph ink: `text-gold-ink`, not a raw hex

### Empty, loading, error

- Empty title: `text-body font-label`. Description: `text-ui text-muted-foreground`, centred, `max-w-80`.
- Inline empty line: `m-0 px-3 py-4 text-ui text-muted-foreground`.
- Page error title ("This didn't load"): `text-title`.

### Layout and wording rules

- Panes get `min-w-0`, so a long row can't push them wider than the screen.
- Right-pane lists have no `-mx-3`; rows stay inside the pane's padding.
- A trailing action keeps a fixed slot, so rows with and without it line up.
- One destination gets one control.
- A chevron-down opens a menu.
- Org-wide removals confirm first.
- Initials always come from `initialOf`.
- Words: "Needs you" names the place; "approval" names the ask.

### Primitives (ui/*)

- Button sizes:
  - xs: `text-meta`, icon 14
  - sm: `text-meta`, icon 14
  - default: `text-ui`, icon 14
  - md: `text-ui`
  - lg: `text-body`
  - icon and icon-lg: icon 18
  - icon-sm and icon-xs: icon 14
  - The label weight is `font-label`.
  - destructive: `bg-danger-solid text-danger-ink hover:bg-danger-hover`
  - success: `bg-ok-solid text-ok-ink hover:bg-ok-hover`
  - scene: `bg-scene-scrim text-on-scene`
  - secondary hover: `shadow-ring-strong`
- Menus:
  - surface: `bg-popover` (overlay), `rim-glass rounded-card`
  - items: `h-8 px-2 gap-2 rounded-item text-ui focus:bg-state-selected`, icons 14
  - labels: `text-meta text-muted-foreground`
  - shortcut: `text-meta tabular-nums text-muted-foreground`, with no wide tracking
  - destructive item focus: `bg-danger-soft`
- Tooltip: `h-6 px-2 rounded-item bg-overlay text-foreground text-meta leading-none shadow-overlay`,
  with the stem in `bg-overlay`.
- Kbd: `h-5 px-1 rounded-xs text-meta bg-state-selected shadow-hair`.
- Dialog title: `text-title`. Dialog: `rounded-window shadow-dialog`. Scrim: `bg-[var(--shade-99)]`.
- Empty: as above.
- Toast title: `text-ui font-label`.
- Switch: `transition-[background-color,box-shadow] duration-140 ease-finish`; thumb
  `bg-[var(--thumb)]` with `shadow-raised`, moved as in §5 Toggles.
- Input and textarea: `text-ui max-md:text-[16px]`.
- Card: the header and footer inherit the radius through `overflow-hidden`; description `text-ui
  text-muted-foreground`; title `text-body font-label`.
- Item: title `text-ui font-label`, description `text-meta`; raised hover `hover:bg-state-hover
  hover:shadow-ring-strong`.
- Badge: `text-meta`, with no radius on the text-only variant.

## 7. Follow-ups (not in this pass)

- Add a CI grep that fails on `text-\[[0-9]`, `rounded-\[[0-9]`, `transition-all` and `font-bold`
  outside an allow-list (wordmark, `max-md:text-[16px]`, inline code, `rounded-[6px]` on tiles,
  `rounded-t-[10px]` on tabs). Add it once all three build groups have landed.
- Remove the legacy colour aliases once a grep shows no remaining uses.
- Confirm in DevTools that Plus Jakarta Sans ships `tnum`.
