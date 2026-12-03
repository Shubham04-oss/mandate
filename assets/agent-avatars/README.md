# Agent avatars

Thirty star-and-moon characters for the agent, kept here as assets until the app uses them.
Nothing imports them yet.

Each character has a folder with three self-contained, animated SVGs (64 × 64, no background):

| File | State |
| --- | --- |
| `idle.svg` | Floats slowly and blinks now and then |
| `working.svg` | The character's own move (see `manifest.json`) |
| `sleeping.svg` | Eyes closed, slow breathing, drifting z's; flames and beams dim |

- Each file carries its own CSS, so it animates as an `<img>` too. Inlined, the state is the root
  `<svg>` class (`idle`, `working` or `sleeping`).
- Motion stops for anyone with reduced motion turned on.
- The colours are written into each file for now. When we build the component, map them to roles
  (body, shade, ink, accent, blush) and point those at the design tokens; keep the white eye
  highlights and blush fixed.
- `manifest.json` lists each character's number, id, name and working move. `preview.html` shows all
  of them in every state, on a dark or light background.

## Changing them

The files are generated. Edit the drawings in `build.mjs` (in this folder), then run from the repo
root:

```bash
node assets/agent-avatars/build.mjs
```

The script centres every character and scales it to the same visual weight from measured bounds
(`BOUNDS`). If you change a drawing, re-measure its bounds.
