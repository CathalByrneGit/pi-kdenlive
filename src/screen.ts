/**
 * Desktop capture with a coordinate mapping, so a box the model draws on the
 * screenshot it saw can be translated to the overlay's desktop coordinates
 * regardless of HiDPI scaling or Pi's automatic image resizing.
 */
import { exec } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { imageSize, isMissingBinary, run } from "./media.ts";

const execAsync = promisify(exec);

/** Long edge of the image handed to the model. Below Pi's 2000px auto-resize and vision models' sweet spot. */
export const MAX_SHOT_EDGE = Number(process.env.KDENLIVE_COACH_MAX_SHOT_EDGE ?? 1568);

/** Close-ups are enlarged towards this long edge (max 4x). */
export const MIN_ZOOM_EDGE = 1000;

export interface Shot {
  id: string;
  /** Pixel size of the image the model received. */
  width: number;
  height: number;
  /** Normalized region of the full desktop this image covers. */
  region: { x: number; y: number; w: number; h: number };
  /** Size of the raw desktop capture in physical pixels. */
  rawWidth: number;
  rawHeight: number;
  grid?: number;
}

export interface CaptureResult {
  shot: Shot;
  png: Buffer;
  tool: string;
}

interface Capturer {
  name: string;
  args: (file: string) => [string, string[]];
  /** Only try when this returns true (cheap environment check). */
  when?: () => boolean;
}

const env = process.env;
const isWayland = () => !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland";

const CAPTURERS: Capturer[] = [
  { name: "spectacle", args: (f) => ["spectacle", ["-b", "-n", "-f", "-o", f]] },
  { name: "grim", args: (f) => ["grim", [f]], when: () => isWayland() },
  { name: "gnome-screenshot", args: (f) => ["gnome-screenshot", ["-f", f]] },
  { name: "maim", args: (f) => ["maim", [f]], when: () => !isWayland() || !!env.DISPLAY },
  { name: "scrot", args: (f) => ["scrot", ["-o", f]], when: () => !isWayland() || !!env.DISPLAY },
  { name: "import", args: (f) => ["import", ["-window", "root", f]], when: () => !isWayland() || !!env.DISPLAY },
];

async function waitForFile(file: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await stat(file)).size > 0) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** Capture the full desktop to `file`. Returns the name of the tool that worked. */
async function captureDesktop(file: string): Promise<string> {
  const custom = env.KDENLIVE_COACH_SCREENSHOT_CMD;
  if (custom) {
    const quoted = `'${file.replace(/'/g, `'\\''`)}'`;
    await execAsync(custom.includes("{file}") ? custom.replaceAll("{file}", quoted) : `${custom} ${quoted}`, { timeout: 20_000 });
    if (await waitForFile(file, 3000)) return "KDENLIVE_COACH_SCREENSHOT_CMD";
    throw new Error("KDENLIVE_COACH_SCREENSHOT_CMD ran but produced no file");
  }

  const errors: string[] = [];
  for (const c of CAPTURERS) {
    if (c.when && !c.when()) continue;
    const [cmd, args] = c.args(file);
    try {
      await run(cmd, args, 20_000);
      if (await waitForFile(file, 3000)) return c.name;
      errors.push(`${c.name}: no output file`);
    } catch (e) {
      if (!isMissingBinary(e)) errors.push(`${c.name}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `No screenshot tool worked. Install spectacle (KDE), grim (wlroots Wayland), gnome-screenshot, maim or scrot, ` +
      `or set KDENLIVE_COACH_SCREENSHOT_CMD (use {file} for the output path).${errors.length ? ` Errors: ${errors.join("; ")}` : ""}`,
  );
}

let shotCounter = 0;
const shots = new Map<string, Shot>();

export function getShot(id?: string): Shot | undefined {
  if (id) return shots.get(id);
  let last: Shot | undefined;
  for (const s of shots.values()) last = s;
  return last;
}

export interface CaptureOptions {
  /** Zoom region in the pixel space of an earlier shot. */
  zoom?: { shot?: string; x: number; y: number; w: number; h: number };
  /** Draw a light grid every N output pixels. */
  grid?: number;
}

export async function captureScreen(opts: CaptureOptions = {}): Promise<CaptureResult> {
  const dir = await mkdtemp(join(tmpdir(), "kdenlive-coach-shot-"));
  try {
    const raw = join(dir, "raw.png");
    const tool = await captureDesktop(raw);
    const { width: rawW, height: rawH } = await imageSize(raw);

    // Normalized region to keep.
    let region = { x: 0, y: 0, w: 1, h: 1 };
    if (opts.zoom) {
      const base = getShot(opts.zoom.shot);
      if (!base) throw new Error(`Unknown shot "${opts.zoom.shot ?? "(latest)"}". Take a full screenshot first.`);
      region = shotRectToNormalized(base, opts.zoom);
    }

    const cropW = Math.max(16, Math.round(region.w * rawW));
    const cropH = Math.max(16, Math.round(region.h * rawH));
    const cropX = Math.min(Math.max(0, Math.round(region.x * rawW)), rawW - cropW);
    const cropY = Math.min(Math.max(0, Math.round(region.y * rawH)), rawH - cropH);
    // Re-derive the region from the integer crop so the mapping is exact.
    region = { x: cropX / rawW, y: cropY / rawH, w: cropW / rawW, h: cropH / rawH };

    // Full shots are only ever shrunk. Close-ups are enlarged (up to 4x, to ~MIN_ZOOM_EDGE px) so a vision
    // model can actually read small icons; at native size a toolbar crop is only a couple of hundred px wide.
    const longEdge = Math.max(cropW, cropH);
    const scale = opts.zoom
      ? Math.min(MAX_SHOT_EDGE / longEdge, Math.max(1, Math.min(4, MIN_ZOOM_EDGE / longEdge)))
      : Math.min(1, MAX_SHOT_EDGE / longEdge);
    const outW = Math.max(2, Math.round((cropW * scale) / 2) * 2);
    const outH = Math.max(2, Math.round((cropH * scale) / 2) * 2);

    const filters = [`crop=${cropW}:${cropH}:${cropX}:${cropY}`, `scale=${outW}:${outH}:flags=lanczos`];
    if (opts.grid && opts.grid >= 20) filters.push(`drawgrid=w=${opts.grid}:h=${opts.grid}:t=1:c=magenta@0.45`);

    const out = join(dir, "shot.png");
    await run("ffmpeg", ["-y", "-v", "error", "-i", raw, "-vf", filters.join(","), "-frames:v", "1", out]);
    const png = await readFile(out);

    const shot: Shot = {
      id: `shot-${++shotCounter}`,
      width: outW,
      height: outH,
      region,
      rawWidth: rawW,
      rawHeight: rawH,
      grid: opts.grid && opts.grid >= 20 ? opts.grid : undefined,
    };
    shots.set(shot.id, shot);
    while (shots.size > 20) shots.delete(shots.keys().next().value as string);
    return { shot, png, tool };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Convert a rectangle in a shot's pixel space into normalized full-desktop coordinates. */
export function shotRectToNormalized(shot: Shot, r: { x: number; y: number; w: number; h: number }) {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(r.x, 0, shot.width);
  const y0 = clamp(r.y, 0, shot.height);
  const x1 = clamp(r.x + Math.max(1, r.w), 0, shot.width);
  const y1 = clamp(r.y + Math.max(1, r.h), 0, shot.height);
  return {
    x: shot.region.x + (x0 / shot.width) * shot.region.w,
    y: shot.region.y + (y0 / shot.height) * shot.region.h,
    w: (Math.max(1, x1 - x0) / shot.width) * shot.region.w,
    h: (Math.max(1, y1 - y0) / shot.height) * shot.region.h,
  };
}

/** Test hook. */
export function _registerShot(s: Shot) {
  shots.set(s.id, s);
}
