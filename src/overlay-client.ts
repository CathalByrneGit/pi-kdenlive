/** UDP client for overlay/overlay.py plus process management. */
import * as dgram from "node:dgram";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";

export const OVERLAY_HOST = "127.0.0.1";
export const OVERLAY_PORT = Number(process.env.KDENLIVE_COACH_OVERLAY_PORT ?? 47123);

export interface OverlayBox {
  /** Normalized desktop coordinates, 0..1 */
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
}

export interface OverlayReply {
  ok: boolean;
  pid?: number;
  screens?: Array<{ name: string; x: number; y: number; w: number; h: number; dpr: number }>;
  [k: string]: unknown;
}

/** Send a command and wait for the overlay's JSON reply (or reject on timeout). */
export function overlayRequest(payload: Record<string, unknown>, timeoutMs = 800): Promise<OverlayReply> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error("overlay did not respond"));
    }, timeoutMs);
    sock.once("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      try {
        resolve(JSON.parse(msg.toString("utf8")) as OverlayReply);
      } catch (e) {
        reject(e as Error);
      }
    });
    sock.once("error", (err) => {
      clearTimeout(timer);
      sock.close();
      reject(err);
    });
    sock.send(Buffer.from(JSON.stringify(payload)), OVERLAY_PORT, OVERLAY_HOST, (err) => {
      if (err) {
        clearTimeout(timer);
        sock.close();
        reject(err);
      }
    });
  });
}

export async function pingOverlay(timeoutMs = 400): Promise<OverlayReply | undefined> {
  try {
    return await overlayRequest({ cmd: "ping" }, timeoutMs);
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StartResult {
  running: boolean;
  spawnedPid?: number;
  error?: string;
}

/**
 * Make sure an overlay is listening. Re-uses one that is already running (e.g. from
 * another Pi session); otherwise spawns overlay.py detached and waits for it to answer.
 */
export async function ensureOverlay(scriptPath: string): Promise<StartResult> {
  if (await pingOverlay()) return { running: true };
  try {
    await access(scriptPath);
  } catch {
    return { running: false, error: `overlay script not found at ${scriptPath}` };
  }
  const python = process.env.KDENLIVE_COACH_PYTHON || "python3";
  let spawnError: string | undefined;
  const child = spawn(python, [scriptPath], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  child.on("error", (e) => {
    spawnError = e.message;
  });
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });

  for (let i = 0; i < 25; i++) {
    await sleep(200);
    if (spawnError) return { running: false, error: `could not start ${python}: ${spawnError}` };
    if (await pingOverlay(300)) {
      child.stderr?.destroy();
      child.unref();
      return { running: true, spawnedPid: child.pid };
    }
    if (exited) break;
  }
  const hint = /No module named/.test(stderr)
    ? " (install PyQt6: pip install PyQt6, or your distro's python3-pyqt6 package)"
    : /xcb-cursor|xcb_cursor/.test(stderr) || /no Qt platform plugin/i.test(stderr)
      ? " (Qt's X11 plugin needs libxcb-cursor0: e.g. sudo apt install libxcb-cursor0)"
      : /libEGL/.test(stderr)
        ? " (Qt needs libEGL: e.g. sudo apt install libegl1)"
        : "";
  if (!exited) child.kill();
  return { running: false, error: `overlay failed to start${hint}${stderr ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}` };
}

export async function overlayHighlight(boxes: OverlayBox[], ttlSeconds = 0): Promise<OverlayReply> {
  return overlayRequest({ cmd: "highlight", space: "normalized", boxes, ttl: ttlSeconds });
}

export async function overlayClear(): Promise<OverlayReply | undefined> {
  try {
    return await overlayRequest({ cmd: "clear" });
  } catch {
    return undefined;
  }
}

export async function overlayQuit(): Promise<void> {
  try {
    await overlayRequest({ cmd: "quit" }, 400);
  } catch {
    /* already gone */
  }
}
