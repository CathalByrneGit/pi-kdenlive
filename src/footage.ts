/** Extract evenly spaced still frames from a clip for vision analysis. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fmtSeconds, probeVideo, run, type ProbeInfo } from "./media.ts";

export interface FrameResult {
  info: ProbeInfo;
  frames: Array<{ time: number; jpeg: Buffer }>;
  rangeStart: number;
  rangeEnd: number;
}

export async function extractFrames(
  file: string,
  opts: { count: number; start?: number; end?: number; width?: number },
  signal?: AbortSignal,
): Promise<FrameResult> {
  const info = await probeVideo(file, signal);
  if (!info.width) throw new Error("No video stream found in this file (is it audio-only?).");
  const duration = info.duration > 0 ? info.duration : 1;
  const rangeStart = Math.min(Math.max(0, opts.start ?? 0), Math.max(0, duration - 0.05));
  const rangeEnd = Math.min(duration, Math.max(rangeStart + 0.05, opts.end ?? duration));
  const span = rangeEnd - rangeStart;
  const count = opts.count;
  // Sample the middle of each equal slice, so we never ask for the very last (often missing) frame.
  const times = Array.from({ length: count }, (_, i) => rangeStart + ((i + 0.5) * span) / count);
  const width = opts.width ?? 768;

  const dir = await mkdtemp(join(tmpdir(), "kdenlive-coach-frames-"));
  try {
    const frames: Array<{ time: number; jpeg: Buffer }> = [];
    // Small concurrency so long-GOP files do not hammer the CPU.
    const queue = times.map((t, i) => ({ t, i }));
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const out = join(dir, `f${String(job.i).padStart(2, "0")}.jpg`);
        await run(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", job.t.toFixed(3), "-i", file, "-frames:v", "1", "-vf", `scale='min(${width},iw)':-2`, "-q:v", "4", out],
          60_000,
          signal,
        );
        try {
          frames.push({ time: job.t, jpeg: await readFile(out) });
        } catch {
          /* seek past the end on a broken file: skip */
        }
      }
    });
    await Promise.all(workers);
    frames.sort((a, b) => a.time - b.time);
    if (frames.length === 0) throw new Error("ffmpeg produced no frames for this file/range.");
    return { info, frames, rangeStart, rangeEnd };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function describeProbe(name: string, info: ProbeInfo): string {
  const parts = [
    `${name}: ${fmtSeconds(info.duration)} long`,
    info.width && info.height ? `${info.width}x${info.height}` : "",
    info.fps ? `${info.fps.toFixed(info.fps % 1 ? 3 : 0)} fps` : "",
    info.videoCodec ? `video ${info.videoCodec}` : "",
    info.audioCodec ? `audio ${info.audioCodec}${info.audioChannels ? ` (${info.audioChannels}ch)` : ""}` : "no audio",
    info.rotation ? `rotation ${info.rotation}°` : "",
  ].filter(Boolean);
  return parts.join(", ");
}
