# pi-kdenlive — Kdenlive Mentor & Editing Coach for Pi

A [Pi](https://github.com/earendil-works/pi) extension that turns Pi into a patient video-editing mentor sitting beside Kdenlive. It **teaches rather than edits**: it translates your rough ideas into film grammar (J-cut, L-cut, match cut, speed ramp…), shows you where to click and draws a **click-through highlight box on your real screen**. It can also study your footage and read your saved project's timeline.

| Tool (model-facing) | What it does |
| --- | --- |
| `capture_kdenlive_screen` | Screenshot of your desktop (optionally a zoomed close-up + measuring grid) so the coach can see your Kdenlive layout |
| `highlight_kdenlive_ui` | Draws up to 6 numbered, glowing, **click-through** boxes with labels over Kdenlive, or clears them |
| `inspect_footage_frames` | Pulls evenly spaced frames + resolution/fps/codec info from a clip with ffmpeg for cinematography feedback |
| `read_kdenlive_project` | Reads a `.kdenlive` file **read-only**: bin, tracks (V1/V2/A1…), clip timecodes, gaps, speed changes, effects, mixes, compositions, guides |

| Command | |
| --- | --- |
| `/coach [on\|off\|status]` | Toggle coach mode (mentor persona + the tools above) |
| `/clear-highlight` | Remove any on-screen highlight |
| `/kdenlive-keys` | Toggle a shortcut cheat sheet above the editor |

![Highlight over Kdenlive's razor tool](docs/screenshots/01-highlight-razor.png)

<details><summary>More screenshots (real Kdenlive 23.08 on X11, driven through a Pi session)</summary>

Numbered steps on the timeline:

![Numbered steps](docs/screenshots/02-numbered-steps.png)

Click-through: clicking inside the highlight switches Kdenlive from Selection (top) to Razor (bottom):

![Click-through](docs/screenshots/03-click-through.png)

What the model sees when it zooms into the toolbar, and stacked labels for neighbouring targets:

![Model zoom view](docs/screenshots/04-model-zoom-view.png)
![Stacked labels](docs/screenshots/05-stacked-labels.png)

</details>

## Coach mode

The mentor persona ([`MENTOR.md`](MENTOR.md)) and the four tools are only active in **coach mode**, so the extension doesn't hijack your normal coding sessions. Coach mode turns on automatically when:

- you start Pi in a folder that contains a `.kdenlive` file, or
- you start Pi with `pi --coach` (or `KDENLIVE_COACH=1`), or
- you run `/coach on`.

The choice is remembered per session.

## Requirements

- **Pi** 1.7+ and Node 22.18+
- **ffmpeg / ffprobe** (footage frames and screenshot processing)
- **Python 3 + PyQt6** for the highlight overlay: `sudo apt install python3-pyqt6` · `sudo dnf install python3-pyqt6` · `sudo pacman -S python-pyqt6` · or `pip install PyQt6` (pip's Qt also needs `libxcb-cursor0` on X11/XWayland)
- On X11 a **compositor** must be running for the overlay to be transparent (KDE/GNOME have one built in; on bare window managers use e.g. `picom`)
- A screenshot CLI, tried in this order: `spectacle` (KDE), `grim` (wlroots Wayland), `gnome-screenshot`, `maim`, `scrot`, `import` (ImageMagick). Or set `KDENLIVE_COACH_SCREENSHOT_CMD`.
- A **vision-capable model** in Pi (`/model`).

## Install

```bash
pi install git:github.com/cathalbyrnegit/pi-kdenlive
```

or clone it into Pi's extension folder:

```bash
git clone https://github.com/cathalbyrnegit/pi-kdenlive ~/.pi/agent/extensions/kdenlive-coach
```

There are no runtime npm dependencies (Pi provides `typebox` and its own APIs), so no `npm install` is needed to use it.

## Side-by-side workspace

1. Tile **Kdenlive** on the left ~75% of the screen and a narrow terminal running `pi` on the right ~25%. (KDE Plasma: *right-click title bar → More Actions → Configure Special Window Settings* to save the layout.)
2. `cd` into your project folder and run `pi` (coach mode switches on because a `.kdenlive` file is there), and pick a vision model with `/model`.
3. Ask things like *"How do I make the next person start talking before the first guy finishes?"*, *"Point to where I change clip speed"*, *"Look at interview_a.mp4 — is my framing OK?"* or *"Check my timeline for gaps"*.

The overlay starts in the background when coach mode turns on. It never takes mouse or keyboard input, so you keep clicking Kdenlive right through it.

## How highlighting stays accurate

Pi shrinks large images before the model sees them, and HiDPI scaling means screenshot pixels ≠ window coordinates. So the coach never deals in raw screen coordinates:

1. `capture_kdenlive_screen` returns an image of a known size (long edge ≤ 1568 px) and a **shot id**, and remembers which part of the desktop that image covers.
2. The model measures boxes **in that image's pixels**. For small toolbar icons it first asks for a zoomed close-up (`zoom`) and optionally a measuring `grid`.
3. `highlight_kdenlive_ui` converts the boxes to fractions of the desktop. The overlay maps those onto its own logical coordinates, one overlay window per monitor.

## Configuration (environment variables)

| Variable | Default | |
| --- | --- | --- |
| `KDENLIVE_COACH` | – | `1` turns coach mode on at startup |
| `KDENLIVE_COACH_SCREENSHOT_CMD` | – | Custom capture command; `{file}` is replaced with the output path, e.g. `grim {file}` |
| `KDENLIVE_COACH_PYTHON` | `python3` | Python used to run the overlay |
| `KDENLIVE_COACH_OVERLAY_PORT` | `47123` | UDP port (localhost only) between Pi and the overlay |
| `KDENLIVE_COACH_COLOR` | `#00E5FF` | Highlight colour |
| `KDENLIVE_COACH_MAX_SHOT_EDGE` | `1568` | Long edge of screenshots sent to the model |

## Troubleshooting

- **"screen highlights unavailable"**: run `python3 overlay/overlay.py` by hand to see the error (usually PyQt6 not installed). `/coach status` shows whether the overlay is running.
- **Highlights block clicks or don't appear on Wayland**: some compositors ignore Qt's input-transparency or always-on-top hints for normal windows. Try `QT_QPA_PLATFORM=xcb pi` to run the overlay through XWayland.
- **Highlight is offset on multi-monitor setups**: the mapping assumes all monitors use the same scale factor. With mixed scaling, keep Kdenlive on the primary monitor or use a single monitor.
- **The project summary looks stale**: the tool reads the *saved* file, so press `Ctrl+S` in Kdenlive first.

## Development

```bash
npm install          # dev-only: TypeScript + Pi types
npm run check        # typecheck + unit tests (parser, timecodes, XML)
npm run test:e2e     # drives a real Pi session with a scripted model: all four tools + overlay (headless)
```

Layout:

```text
MENTOR.md              mentor persona, injected as a system-prompt section in coach mode
overlay/overlay.py     click-through PyQt6 overlay (UDP JSON protocol documented in the file)
src/index.ts           extension entry: coach mode, tools, commands
src/screen.ts          desktop capture + shot→desktop coordinate mapping
src/overlay-client.ts  overlay process management + UDP client
src/footage.ts         ffmpeg frame extraction
src/kdenlive-project.ts / src/xml.ts   dependency-free .kdenlive (MLT XML) reader
test/                  unit tests, fixture project, end-to-end session test
```
