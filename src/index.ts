/**
 * Kdenlive Coach — a Pi extension that turns Pi into a video-editing mentor
 * sitting beside Kdenlive: it can look at the screen, draw click-through
 * highlight boxes over Kdenlive's UI, inspect footage frames with ffmpeg and
 * read (never write) .kdenlive project files.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatProjectSummary, parseKdenliveProject } from "./kdenlive-project.ts";
import { describeProbe, extractFrames } from "./footage.ts";
import { fmtSeconds, isMissingBinary, parseSeconds } from "./media.ts";
import { ensureOverlay, overlayClear, overlayHighlight, overlayQuit, pingOverlay } from "./overlay-client.ts";
import { captureScreen, getShot, shotRectToNormalized } from "./screen.ts";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_SCRIPT = join(PKG_ROOT, "overlay", "overlay.py");
const MENTOR_FILE = join(PKG_ROOT, "MENTOR.md");

const TOOL_NAMES = ["capture_kdenlive_screen", "highlight_kdenlive_ui", "inspect_footage_frames", "read_kdenlive_project"];
const STATE_ENTRY = "kdenlive-coach-state";
const SECTION = "kdenlive_mentor";

function resolveUserPath(p: string, cwd: string): string {
  let s = p.trim().replace(/^@/, "");
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  if (s === "~" || s.startsWith("~/")) s = join(homedir(), s.slice(1));
  if (s.startsWith("file://")) s = fileURLToPath(s);
  return isAbsolute(s) ? s : resolve(cwd, s);
}

async function findKdenliveFiles(dir: string, depth = 2): Promise<Array<{ path: string; mtime: number }>> {
  const found: Array<{ path: string; mtime: number }> = [];
  async function walk(d: string, level: number) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const full = join(d, e.name);
      if (e.isFile() && e.name.endsWith(".kdenlive")) {
        try {
          found.push({ path: full, mtime: (await stat(full)).mtimeMs });
        } catch {
          /* vanished */
        }
      } else if (e.isDirectory() && level < depth) {
        await walk(full, level + 1);
      }
    }
  }
  await walk(dir, 0);
  return found.sort((a, b) => b.mtime - a.mtime);
}

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export default function kdenliveCoach(pi: ExtensionAPI) {
  let enabled = false;
  let mentorPrompt: string | undefined;
  let spawnedOverlayPid: number | undefined;
  let overlayWarned = false;
  let cheatVisible = false;

  pi.registerFlag("coach", {
    description: "Start Pi in Kdenlive coach mode (mentor persona + screen/footage/project tools)",
    type: "boolean",
    default: false,
  });

  async function loadMentorPrompt(): Promise<string> {
    if (mentorPrompt === undefined) {
      try {
        mentorPrompt = (await readFile(MENTOR_FILE, "utf8")).trim();
      } catch {
        mentorPrompt = "You are a patient Kdenlive and video-editing coach. Guide the user; never do the editing for them.";
      }
    }
    return mentorPrompt;
  }

  async function startOverlay(ctx: ExtensionContext, quiet = false): Promise<{ running: boolean; error?: string }> {
    const res = await ensureOverlay(OVERLAY_SCRIPT);
    if (res.spawnedPid) spawnedOverlayPid = res.spawnedPid;
    if (!res.running && !quiet && !overlayWarned) {
      overlayWarned = true;
      ctx.ui.notify(`Kdenlive coach: screen highlights unavailable — ${res.error}`, "warning");
    }
    return res;
  }

  async function setEnabled(on: boolean, ctx: ExtensionContext, persist: boolean) {
    const wasEnabled = enabled;
    enabled = on;
    const active = new Set(pi.getActiveTools());
    for (const t of TOOL_NAMES) {
      if (on) active.add(t);
      else active.delete(t);
    }
    pi.setActiveTools([...active]);
    ctx.ui.setStatus("kdenlive-coach", on ? "🎬 Kdenlive coach" : undefined);
    if (persist) pi.appendEntry(STATE_ENTRY, { enabled: on });
    if (on) {
      await loadMentorPrompt();
      void startOverlay(ctx);
    } else if (wasEnabled) {
      await overlayClear();
    }
  }

  // ------------------------------------------------------------------ lifecycle

  pi.on("session_start", async (_event, ctx) => {
    let restored: boolean | undefined;
    for (const entry of ctx.sessionManager.getEntries()) {
      const e = entry as { type?: string; customType?: string; data?: { enabled?: boolean } };
      if (e.type === "custom" && e.customType === STATE_ENTRY && typeof e.data?.enabled === "boolean") {
        restored = e.data.enabled;
      }
    }
    let on = restored;
    if (on === undefined) {
      on =
        pi.getFlag("coach") === true ||
        process.env.KDENLIVE_COACH === "1" ||
        (await findKdenliveFiles(ctx.cwd, 1)).length > 0;
    }
    await setEnabled(on, ctx, false);
  });

  pi.on("session_shutdown", async (event) => {
    if (event.reason === "quit" && spawnedOverlayPid !== undefined) {
      await overlayQuit();
      spawnedOverlayPid = undefined;
    }
  });

  pi.on("before_agent_start", async (event) => {
    const sections = event.systemPromptOptions.sections;
    if (enabled) {
      sections[SECTION] = await loadMentorPrompt();
    } else {
      delete sections[SECTION];
    }
  });

  // ------------------------------------------------------------------ tools

  pi.registerTool({
    name: "capture_kdenlive_screen",
    label: "Look at screen",
    description:
      "Takes a screenshot of the user's desktop so you can see Kdenlive's current layout and locate panels/buttons. " +
      "Returns an image plus a shot id. Box coordinates for highlight_kdenlive_ui are measured in this image's pixels. " +
      "Pass `zoom` (a rectangle in an earlier shot's pixels) to get a sharper close-up of a small area such as a toolbar.",
    promptSnippet: "See the user's screen (Kdenlive layout) as an image, optionally zoomed into a region",
    promptGuidelines: [
      "Use capture_kdenlive_screen before pointing at any Kdenlive UI element; never guess positions from memory.",
      "Use capture_kdenlive_screen with zoom on the area around small toolbar icons before highlighting them.",
    ],
    defaultActive: false,
    executionMode: "sequential",
    parameters: Type.Object({
      zoom: Type.Optional(
        Type.Object(
          {
            shot: Type.Optional(Type.String({ description: "Shot id the rectangle refers to (default: latest shot)" })),
            x: Type.Number({ description: "Left edge in that shot's pixels" }),
            y: Type.Number({ description: "Top edge in that shot's pixels" }),
            w: Type.Number({ description: "Width in that shot's pixels" }),
            h: Type.Number({ description: "Height in that shot's pixels" }),
          },
          { description: "Capture a fresh screenshot cropped to this region for a close-up" },
        ),
      ),
      grid: Type.Optional(
        Type.Number({ description: "Overlay a measuring grid every N image pixels (e.g. 50 or 100). Omit for a clean image." }),
      ),
    }),
    async execute(_id, params) {
      try {
        const { shot, png, tool } = await captureScreen({ zoom: params.zoom, grid: params.grid });
        const zoomNote = params.zoom
          ? ` This is a close-up covering ${(shot.region.w * 100).toFixed(0)}% x ${(shot.region.h * 100).toFixed(0)}% of the desktop.`
          : "";
        const gridNote = shot.grid ? ` Grid lines every ${shot.grid}px.` : "";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Screenshot ${shot.id}: ${shot.width}x${shot.height} px (desktop is ${shot.rawWidth}x${shot.rawHeight} physical px).${zoomNote}${gridNote} ` +
                `To point at something, call highlight_kdenlive_ui with boxes in this image's pixel coordinates and shot "${shot.id}".`,
            },
            { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
          ],
          details: { shot, tool },
        };
      } catch (e) {
        if (isMissingBinary(e)) throw new Error("ffmpeg/ffprobe is not installed; it is needed to process screenshots.");
        throw e;
      }
    },
  });

  const boxSchema = Type.Object({
    x: Type.Number({ description: "Left edge in screenshot pixels" }),
    y: Type.Number({ description: "Top edge in screenshot pixels" }),
    w: Type.Number({ description: "Width in screenshot pixels" }),
    h: Type.Number({ description: "Height in screenshot pixels" }),
    label: Type.Optional(Type.String({ description: 'Short action label, e.g. "Razor tool (X)"' })),
  });

  pi.registerTool({
    name: "highlight_kdenlive_ui",
    label: "Highlight on screen",
    description:
      "Draws glowing, click-through highlight boxes with labels over the user's real screen (on top of Kdenlive), " +
      "or clears them. Coordinates are pixels in a screenshot from capture_kdenlive_screen. Several boxes are numbered 1, 2, 3…",
    promptSnippet: "Draw/clear click-through highlight boxes over Kdenlive's UI on the user's screen",
    promptGuidelines: [
      "Use highlight_kdenlive_ui with clear: true once the user has found the highlighted control or the conversation moves on.",
    ],
    defaultActive: false,
    executionMode: "sequential",
    parameters: Type.Object({
      boxes: Type.Optional(Type.Array(boxSchema, { description: "Boxes to draw (max 6). Replaces any current highlight." })),
      shot: Type.Optional(Type.String({ description: "Shot id the coordinates refer to (default: latest screenshot)" })),
      clear: Type.Optional(Type.Boolean({ description: "Remove all highlights" })),
      ttlSeconds: Type.Optional(Type.Number({ description: "Auto-clear after this many seconds (default: stay until cleared)" })),
    }),
    prepareArguments(args) {
      // Accept the single-box shorthand {x, y, w, h, label}.
      const a = (args ?? {}) as Record<string, unknown>;
      if (!a.boxes && typeof a.x === "number" && typeof a.y === "number") {
        const { x, y, w, h, label, ...rest } = a;
        return { ...rest, boxes: [{ x, y, w: w ?? 80, h: h ?? 40, label }] } as never;
      }
      return args as never;
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.clear || !params.boxes?.length) {
        await overlayClear();
        return { content: [{ type: "text" as const, text: "Cleared the on-screen highlight." }], details: { cleared: true } };
      }
      const shot = getShot(params.shot);
      if (!shot) {
        throw new Error(
          params.shot
            ? `Unknown shot id "${params.shot}". Call capture_kdenlive_screen and use the id it returns.`
            : "No screenshot yet. Call capture_kdenlive_screen first, then measure the box in that image.",
        );
      }
      if (!(await pingOverlay())) {
        const res = await startOverlay(ctx, true);
        if (!res.running) {
          throw new Error(
            `The highlight overlay is not running and could not be started: ${res.error}. ` +
              "Describe the location in words instead (and tell the user how to fix the overlay if relevant).",
          );
        }
      }
      const boxes = params.boxes.slice(0, 6).map((b) => ({ ...shotRectToNormalized(shot, b), label: b.label }));
      await overlayHighlight(boxes, params.ttlSeconds ?? 0);
      const labels = params.boxes.map((b, i) => `${i + 1}. ${b.label ?? "(no label)"}`).join("; ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Highlighted ${boxes.length} area(s) on screen (from ${shot.id}): ${labels}. If unsure it landed correctly, capture again to check.`,
          },
        ],
        details: { cleared: false, shot: shot.id, boxes },
      };
    },
  });

  pi.registerTool({
    name: "inspect_footage_frames",
    label: "Inspect footage",
    description:
      "Extracts evenly spaced still frames (plus resolution, fps, codecs, duration) from a video clip with ffmpeg so you can " +
      "critique framing, lighting, movement and continuity. Optionally limit to a time range.",
    promptSnippet: "Look at evenly spaced frames from a video file (cinematography/pacing analysis)",
    defaultActive: false,
    parameters: Type.Object({
      videoPath: Type.String({ description: "Path to the video file (.mp4, .mov, .mkv, …); relative paths resolve from the working directory" }),
      frameCount: Type.Optional(Type.Number({ description: "Number of frames (1–12, default 6)" })),
      start: Type.Optional(Type.String({ description: 'Range start, seconds or timecode like "1:05" (default: beginning)' })),
      end: Type.Optional(Type.String({ description: 'Range end, seconds or timecode like "1:20" (default: end of clip)' })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const file = resolveUserPath(params.videoPath, ctx.cwd);
      try {
        await stat(file);
      } catch {
        throw new Error(`File not found: ${file}`);
      }
      const count = Math.min(Math.max(Math.round(params.frameCount ?? 6), 1), 12);
      onUpdate?.({ content: [{ type: "text", text: `Extracting ${count} frames…` }], details: undefined });
      let res;
      try {
        res = await extractFrames(file, { count, start: parseSeconds(params.start), end: parseSeconds(params.end) }, signal);
      } catch (e) {
        if (isMissingBinary(e)) throw new Error("ffmpeg/ffprobe is not installed. Install ffmpeg to inspect footage.");
        throw e;
      }
      const name = basename(file);
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        {
          type: "text",
          text:
            `${describeProbe(name, res.info)}. Showing ${res.frames.length} frames from ${fmtSeconds(res.rangeStart)} to ${fmtSeconds(res.rangeEnd)}: ` +
            res.frames.map((f, i) => `#${i + 1} @ ${fmtSeconds(f.time)}`).join(", "),
        },
      ];
      res.frames.forEach((f, i) => {
        content.push({ type: "text", text: `Frame #${i + 1} @ ${fmtSeconds(f.time)}` });
        content.push({ type: "image", data: f.jpeg.toString("base64"), mimeType: "image/jpeg" });
      });
      return { content, details: { videoPath: file, info: res.info, frameTimes: res.frames.map((f) => f.time) } };
    },
  });

  pi.registerTool({
    name: "read_kdenlive_project",
    label: "Read Kdenlive project",
    description:
      "Reads a saved .kdenlive project (read-only) and summarises the Project Bin and every timeline: tracks (V1/V2/A1…), " +
      "clip positions with timecodes, gaps, speed changes, effects, mixes, compositions and guides. " +
      "Without a path it picks the most recently saved .kdenlive file under the working directory.",
    promptSnippet: "Summarise the user's saved .kdenlive project timeline (read-only)",
    defaultActive: false,
    parameters: Type.Object({
      projectPath: Type.Optional(Type.String({ description: "Path to the .kdenlive file (default: newest one in the working directory)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      let file: string;
      let others: string[] = [];
      if (params.projectPath) {
        file = resolveUserPath(params.projectPath, ctx.cwd);
      } else {
        const found = await findKdenliveFiles(ctx.cwd, 2);
        if (found.length === 0) {
          throw new Error(`No .kdenlive files found under ${ctx.cwd}. Ask the user for the project path.`);
        }
        file = found[0].path;
        others = found.slice(1, 6).map((f) => f.path);
      }
      let xml: string;
      let mtime: number;
      try {
        [xml, mtime] = await Promise.all([readFile(file, "utf8"), stat(file).then((s) => s.mtimeMs)]);
      } catch {
        throw new Error(`Cannot read ${file}`);
      }
      const project = parseKdenliveProject(xml);
      const summary = formatProjectSummary(project, { fileName: basename(file) });
      const header = `File: ${file} (last saved ${ago(mtime)} — unsaved changes in Kdenlive are not included)`;
      const more = others.length ? `\nOther projects found: ${others.map((o) => basename(o)).join(", ")}` : "";
      return {
        content: [{ type: "text" as const, text: `${header}\n${summary}${more}` }],
        details: { file, sequences: project.sequences.length, binClips: project.binClips.length },
      };
    },
  });

  // ------------------------------------------------------------------ commands

  pi.registerCommand("coach", {
    description: "Toggle Kdenlive coach mode (on|off|status)",
    getArgumentCompletions: (prefix: string) => {
      const items = ["on", "off", "status"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "status") {
        const ping = await pingOverlay();
        ctx.ui.notify(
          `Kdenlive coach is ${enabled ? "ON" : "OFF"}; overlay ${ping ? `running (pid ${ping.pid}, ${ping.screens?.length ?? "?"} screen(s))` : "not running"}.`,
          "info",
        );
        return;
      }
      const on = arg === "on" ? true : arg === "off" ? false : !enabled;
      overlayWarned = false;
      await setEnabled(on, ctx, true);
      ctx.ui.notify(on ? "🎬 Kdenlive coach mode ON" : "Kdenlive coach mode OFF", "info");
    },
  });

  pi.registerCommand("clear-highlight", {
    description: "Clear any on-screen Kdenlive highlight",
    handler: async (_args, ctx) => {
      await overlayClear();
      ctx.ui.notify("Cleared screen highlight.", "info");
    },
  });

  pi.registerCommand("kdenlive-keys", {
    description: "Show a Kdenlive shortcut cheat sheet above the editor (run again to hide)",
    handler: async (_args, ctx) => {
      cheatVisible = !cheatVisible;
      ctx.ui.setWidget(
        "kdenlive-keys",
        cheatVisible
          ? [
              "Kdenlive keys — S select · X razor · M spacer · Shift+R cut at playhead",
              "I / O set in/out · U add mix (or double-click seam) · Ctrl+G group · Ctrl+Shift+G ungroup",
              "Space play/pause · J K L shuttle · ←/→ one frame · Ctrl+Z undo",
              "Shift+drag edge = trim only audio or video (J/L cuts) · Alt+drag = move one part",
            ]
          : undefined,
      );
    },
  });
}
