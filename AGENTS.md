# pi-kdenlive — agent notes

Pi extension (Kdenlive editing coach). Read README.md for the user-facing picture.

## Commands
- `npm install` — dev deps only (TypeScript, Pi types). Runtime has **no** npm deps.
- `npm run check` — typecheck + unit tests. Run before every commit.
- `npm run test:e2e` — real Pi session driven by Pi's faux model; exercises all 4 tools + overlay headless.
  Needs `ffmpeg`, `python3` + PyQt6, and `libegl1` (Debian/Ubuntu) for Qt to load.

## Conventions
- TypeScript runs unbuilt (Pi loads via jiti; tests via Node type stripping). Keep **erasable syntax only**
  (no enums, namespaces, parameter properties) and import local files with the `.ts` extension.
- Import Pi APIs from `@earendil-works/pi-coding-agent` and schemas from `typebox`. They are host-provided:
  keep them in `peerDependencies`/`devDependencies`, never `dependencies`.
- The coach never edits user media or `.kdenlive` files. `read_kdenlive_project` stays read-only.
- Tools are registered `defaultActive: false` and toggled by coach mode; the persona (`MENTOR.md`) is injected
  as the `kdenlive_mentor` system-prompt section only while coach mode is on.

## Gotchas
- Highlight coordinates are in **screenshot pixels + shot id**, converted to normalized desktop fractions
  (`src/screen.ts`). Never pass raw screen pixels: Pi resizes images (≤2000px) and HiDPI breaks them.
- In Pi transcripts the system prompt arrives as `sections` on `role: "system"` messages, not as `systemPrompt`.
- Kdenlive XML: the black background track is a `<producer>`, not a playlist; track tractors hold 2 playlists
  (the 2nd carries same-track mixes); audio tracks are labelled A1 nearest the video tracks (reverse MLT order);
  transitions/filters with `internal_added` are automatic, not user-made.
- Don't block startup in non-coach sessions (e.g. no UDP round-trips to an overlay that isn't running).
- Real-UI testing works headless: Xvfb + openbox + picom (compositor needed for transparency) + `kdenlive`
  (needs a D-Bus session, `frei0r-plugins`, and pip PyQt6 needs `libxcb-cursor0`). Drive the extension through
  a Pi SDK session with a faux model, screenshot with `scrot`, click with `xdotool`.
- Verify Kdenlive UI/shortcut claims against docs.kdenlive.org before putting them in `MENTOR.md`.
