/** Thin wrappers around ffmpeg/ffprobe and screenshot CLIs. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function run(cmd: string, args: string[], timeoutMs = 60_000, signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    signal,
    encoding: "utf8",
  });
  return stdout;
}

export function isMissingBinary(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function imageSize(file: string): Promise<{ width: number; height: number }> {
  const out = await run("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-of", "csv=p=0:s=x",
    file,
  ]);
  const [w, h] = out.trim().split("x").map(Number);
  if (!w || !h) throw new Error(`could not read image size of ${file}`);
  return { width: w, height: h };
}

export interface ProbeInfo {
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  audioChannels?: number;
  rotation?: number;
}

export async function probeVideo(file: string, signal?: AbortSignal): Promise<ProbeInfo> {
  const out = await run(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,channels:stream_side_data=rotation", "-of", "json", file],
    30_000,
    signal,
  );
  const data = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      channels?: number;
      side_data_list?: Array<{ rotation?: number }>;
    }>;
  };
  const v = data.streams?.find((s) => s.codec_type === "video");
  const a = data.streams?.find((s) => s.codec_type === "audio");
  const rate = (r?: string) => {
    if (!r) return undefined;
    const [n, d] = r.split("/").map(Number);
    return n && d ? n / d : undefined;
  };
  return {
    duration: Number(data.format?.duration) || 0,
    width: v?.width,
    height: v?.height,
    fps: rate(v?.avg_frame_rate) ?? rate(v?.r_frame_rate),
    videoCodec: v?.codec_name,
    audioCodec: a?.codec_name,
    audioChannels: a?.channels,
    rotation: v?.side_data_list?.find((s) => typeof s.rotation === "number")?.rotation,
  };
}

/** Parse "12.5", "75s", "1:02", "00:01:02.5" into seconds. */
export function parseSeconds(v: string | number | undefined): number | undefined {
  if (v === undefined || v === "") return undefined;
  if (typeof v === "number") return v;
  const s = v.trim().replace(/s$/i, "");
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(":").map(Number);
  if (parts.length > 1 && parts.every((p) => Number.isFinite(p))) return parts.reduce((acc, p) => acc * 60 + p, 0);
  return undefined;
}

export function fmtSeconds(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}
