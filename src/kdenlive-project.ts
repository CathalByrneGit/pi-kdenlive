/**
 * Read-only parser for Kdenlive (.kdenlive / MLT XML) project files.
 *
 * Handles the layouts Kdenlive has used over the years:
 *  - 19.04+: each timeline track is a <tractor> holding two <playlist>s
 *    (the second one carries same-track mixes), referenced from a main tractor.
 *  - 23.04+: one or more "sequence" tractors (kdenlive:uuid) wrapped by a final tractor.
 *  - Older files: the main tractor references track playlists directly.
 */
import { basename } from "node:path";
import { child, children, parseXml, prop, type XmlElement } from "./xml.ts";

export interface BinClip {
  id: string;
  name: string;
  type: string;
  durationFrames?: number;
  path?: string;
}

export interface TimelineClip {
  name: string;
  start: number; // frame, inclusive
  end: number; // frame, exclusive
  sourceIn: number;
  sourceOut: number; // inclusive
  speed?: number;
  effects: string[];
  /** True when the clip lives on the track's secondary playlist (part of a same-track mix). */
  mixLayer: boolean;
}

export interface Gap {
  start: number;
  end: number;
}

export interface Track {
  label: string; // "V1", "A2", ...
  name?: string;
  kind: "video" | "audio";
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  clips: TimelineClip[];
  gaps: Gap[];
  mixes: Array<{ service: string; start: number; end: number }>;
  effects: string[];
}

export interface Composition {
  service: string;
  aTrack: string;
  bTrack: string;
  start: number;
  end: number;
}

export interface Guide {
  frame: number;
  comment: string;
}

export interface Sequence {
  id: string;
  name: string;
  tracks: Track[]; // top-to-bottom as shown in Kdenlive (V_n..V1, A1..A_n)
  compositions: Composition[];
  guides: Guide[];
  durationFrames: number;
}

export interface KdenliveProject {
  fps: number;
  width?: number;
  height?: number;
  kdenliveVersion?: string;
  binClips: BinClip[];
  sequences: Sequence[];
  activeSequenceId?: string;
}

// ---------------------------------------------------------------- time helpers

export function parseTime(value: string | undefined, fps: number): number {
  if (value === undefined || value === "") return 0;
  const v = value.trim();
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  // HH:MM:SS.mmm (clock) or HH:MM:SS:FF (SMPTE) or MM:SS.mmm
  const smpte = v.match(/^(\d+):(\d+):(\d+)[:;](\d+)$/);
  if (smpte) {
    const [, h, m, s, f] = smpte.map(Number);
    return Math.round((h * 3600 + m * 60 + s) * fps) + f;
  }
  const parts = v.split(":").map(Number);
  if (parts.every((p) => Number.isFinite(p))) {
    let secs = 0;
    for (const p of parts) secs = secs * 60 + p;
    return Math.round(secs * fps);
  }
  const asFloat = parseFloat(v);
  return Number.isFinite(asFloat) ? Math.round(asFloat) : 0;
}

export function formatTimecode(frames: number, fps: number): string {
  const ifps = Math.max(1, Math.round(fps));
  const sign = frames < 0 ? "-" : "";
  let f = Math.abs(Math.round(frames));
  const ff = f % ifps;
  f = Math.floor(f / ifps);
  const ss = f % 60;
  f = Math.floor(f / 60);
  const mm = f % 60;
  const hh = Math.floor(f / 60);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${sign}${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`;
}

// ---------------------------------------------------------------- parsing

function isBlackRef(id: string): boolean {
  return id === "black_track" || id === "black";
}

function isTruthy(v: string | undefined): boolean {
  return v === "1" || v === "true";
}

function producerName(el: XmlElement | undefined, binNamesById: Map<string, string>): string {
  if (!el) return "unknown";
  const kid = prop(el, "kdenlive:id");
  const clipName = prop(el, "kdenlive:clipname");
  if (clipName) return clipName;
  if (kid && binNamesById.has(kid)) return binNamesById.get(kid)!;
  const service = prop(el, "mlt_service") ?? "";
  const resource = prop(el, "warp_resource") ?? prop(el, "resource") ?? "";
  if (service === "color") return `Color clip (${resource})`;
  if (service === "kdenlivetitle") return "Title clip";
  if (resource) return basename(resource.replace(/^[\d.]+:/, ""));
  return el.attrs.id ?? "unknown";
}

function producerType(el: XmlElement): string {
  const service = prop(el, "mlt_service") ?? "";
  if (service === "color") return "color";
  if (service === "kdenlivetitle") return "title";
  if (service.startsWith("qimage") || service.startsWith("pixbuf")) return "image";
  if (el.name === "tractor") return "sequence";
  const ptype = prop(el, "kdenlive:clip_type");
  if (ptype === "1") return "audio";
  if (ptype === "2") return "video-only";
  const res = prop(el, "resource") ?? "";
  if (/\.(wav|mp3|flac|ogg|m4a|aac|opus)$/i.test(res)) return "audio";
  if (/\.(png|jpe?g|webp|bmp|tiff?|gif|svg)$/i.test(res)) return "image";
  return "av";
}

function filterName(f: XmlElement): string {
  const name = prop(f, "kdenlive_id") ?? prop(f, "mlt_service") ?? f.attrs.mlt_service ?? "effect";
  return isTruthy(prop(f, "disable")) ? `${name} (disabled)` : name;
}

// Filters Kdenlive adds by itself (audio meters, default volume/pan) rather than the user.
const AUTO_FILTERS = new Set(["audiolevel"]);

function userFilters(el: XmlElement): string[] {
  return children(el, "filter")
    .filter((f) => !prop(f, "internal_added") && !AUTO_FILTERS.has(prop(f, "mlt_service") ?? ""))
    .map(filterName);
}

function parseGuides(json: string | undefined): Guide[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json) as Array<{ pos?: number; comment?: string }>;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((g) => typeof g.pos === "number")
      .map((g) => ({ frame: g.pos as number, comment: g.comment ?? "" }))
      .sort((a, b) => a.frame - b.frame);
  } catch {
    return [];
  }
}

export function parseKdenliveProject(xml: string): KdenliveProject {
  const doc = parseXml(xml);
  const mlt = doc.children.find((c) => c.name === "mlt");
  if (!mlt) throw new Error("Not an MLT/Kdenlive project: missing <mlt> root element.");

  const profile = child(mlt, "profile");
  const fpsNum = Number(profile?.attrs.frame_rate_num);
  const fpsDen = Number(profile?.attrs.frame_rate_den) || 1;
  const fps = fpsNum > 0 ? fpsNum / fpsDen : 25;

  const byId = new Map<string, XmlElement>();
  for (const el of mlt.children) {
    if (el.attrs.id) byId.set(el.attrs.id, el);
  }

  // ---- bin
  const mainBin = byId.get("main_bin");
  const binClips: BinClip[] = [];
  const binNamesById = new Map<string, string>();
  if (mainBin) {
    for (const entry of children(mainBin, "entry")) {
      const p = byId.get(entry.attrs.producer ?? "");
      if (!p) continue;
      const kid = prop(p, "kdenlive:id") ?? p.attrs.id ?? "";
      const resource = prop(p, "warp_resource") ?? prop(p, "resource");
      const name = prop(p, "kdenlive:clipname") || (resource ? basename(resource) : p.attrs.id ?? "clip");
      const length = prop(p, "length");
      const out = p.attrs.out;
      binClips.push({
        id: kid,
        name,
        type: producerType(p),
        durationFrames: length ? parseTime(length, fps) : out ? parseTime(out, fps) + 1 : undefined,
        path: resource && !/^0x/i.test(resource) ? resource : undefined,
      });
      if (kid) binNamesById.set(kid, name);
    }
  }

  const docProp = (key: string) => (mainBin ? prop(mainBin, `kdenlive:docproperties.${key}`) : undefined);

  // ---- classify tractors
  const tractors = mlt.children.filter((c) => c.name === "tractor");
  const trackRefs = (t: XmlElement) => children(t, "track").map((tr) => tr.attrs.producer ?? "");
  const referencedAsTrack = new Set<string>();
  for (const t of tractors) for (const r of trackRefs(t)) referencedAsTrack.add(r);

  const isPlaylist = (id: string) => byId.get(id)?.name === "playlist";
  const isTrackTractor = (t: XmlElement) => {
    const refs = trackRefs(t);
    return referencedAsTrack.has(t.attrs.id ?? "") && refs.length > 0 && refs.every(isPlaylist);
  };
  const trackTractorIds = new Set(tractors.filter(isTrackTractor).map((t) => t.attrs.id ?? ""));

  const sequenceTractors = tractors.filter((t) => {
    if (trackTractorIds.has(t.attrs.id ?? "")) return false;
    const refs = trackRefs(t).filter((r) => !isBlackRef(r));
    return refs.length > 0 && refs.some((r) => trackTractorIds.has(r) || (isPlaylist(r) && r !== "main_bin"));
  });

  const sequences = sequenceTractors.map((seq) => parseSequence(seq, byId, trackTractorIds, binNamesById, fps));

  const globalGuides = parseGuides(docProp("guides"));
  for (const s of sequences) if (s.guides.length === 0 && sequences.length === 1) s.guides = globalGuides;

  return {
    fps,
    width: profile?.attrs.width ? Number(profile.attrs.width) : undefined,
    height: profile?.attrs.height ? Number(profile.attrs.height) : undefined,
    kdenliveVersion: docProp("kdenliveversion") ?? mlt.attrs.version,
    binClips,
    sequences,
    activeSequenceId: docProp("activetimeline"),
  };
}

function parsePlaylistClips(
  pl: XmlElement,
  byId: Map<string, XmlElement>,
  binNamesById: Map<string, string>,
  fps: number,
  mixLayer: boolean,
): TimelineClip[] {
  const clips: TimelineClip[] = [];
  let pos = 0;
  for (const item of pl.children) {
    if (item.name === "blank") {
      pos += parseTime(item.attrs.length, fps);
    } else if (item.name === "entry") {
      const p = byId.get(item.attrs.producer ?? "");
      const sIn = parseTime(item.attrs.in, fps);
      const sOut = item.attrs.out !== undefined ? parseTime(item.attrs.out, fps) : sIn;
      const len = Math.max(1, sOut - sIn + 1);
      const speedStr = p ? prop(p, "warp_speed") : undefined;
      const speed = speedStr !== undefined ? Number(speedStr) : undefined;
      clips.push({
        name: producerName(p, binNamesById),
        start: pos,
        end: pos + len,
        sourceIn: sIn,
        sourceOut: sOut,
        speed: speed !== undefined && Number.isFinite(speed) && speed !== 1 ? speed : undefined,
        effects: userFilters(item),
        mixLayer,
      });
      pos += len;
    }
  }
  return clips;
}

function computeGaps(clips: TimelineClip[]): Gap[] {
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const gaps: Gap[] = [];
  let cursor = 0;
  for (const c of sorted) {
    if (c.start > cursor) gaps.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
  }
  return gaps;
}

function parseSequence(
  seq: XmlElement,
  byId: Map<string, XmlElement>,
  trackTractorIds: Set<string>,
  binNamesById: Map<string, string>,
  fps: number,
): Sequence {
  const trackEls = children(seq, "track");
  type Raw = { mltIndex: number; track: Track };
  const raw: Raw[] = [];

  trackEls.forEach((tr, mltIndex) => {
    const ref = tr.attrs.producer ?? "";
    const el = byId.get(ref);
    // Skip the black background producer and anything that is not a real track.
    if (!el || isBlackRef(ref) || !(trackTractorIds.has(ref) || el.name === "playlist")) return;

    const playlists = trackTractorIds.has(ref)
      ? children(el, "track")
          .map((t) => byId.get(t.attrs.producer ?? ""))
          .filter((p): p is XmlElement => !!p)
      : [el];
    const isAudio =
      isTruthy(prop(el, "kdenlive:audio_track")) ||
      playlists.some((p) => isTruthy(prop(p, "kdenlive:audio_track")));
    const hide = tr.attrs.hide ?? "";

    const clips = playlists.flatMap((pl, idx) => parsePlaylistClips(pl, byId, binNamesById, fps, idx > 0));
    clips.sort((a, b) => a.start - b.start || Number(a.mixLayer) - Number(b.mixLayer));

    const mixes = trackTractorIds.has(ref)
      ? children(el, "transition").map((t) => ({
          service: prop(t, "kdenlive_id") ?? prop(t, "mlt_service") ?? "mix",
          start: parseTime(t.attrs.in ?? prop(t, "in"), fps),
          end: parseTime(t.attrs.out ?? prop(t, "out"), fps) + 1,
        }))
      : [];

    raw.push({
      mltIndex,
      track: {
        label: "",
        name: prop(el, "kdenlive:track_name") || playlists.map((p) => prop(p, "kdenlive:track_name")).find(Boolean),
        kind: isAudio ? "audio" : "video",
        // Audio tracks normally carry hide="video"; "both" means muted. Video tracks use "audio"/"both".
        muted: hide === "audio" || hide === "both",
        hidden: !isAudio && (hide === "video" || hide === "both"),
        locked: isTruthy(prop(el, "kdenlive:locked_track")) || playlists.some((p) => isTruthy(prop(p, "kdenlive:locked_track"))),
        clips,
        gaps: computeGaps(clips),
        mixes,
        effects: userFilters(el),
      },
    });
  });

  // Label tracks the way Kdenlive does: video counts up from the bottom (V1 lowest),
  // audio counts down from the video tracks (A1 directly below V1).
  const audio = raw.filter((r) => r.track.kind === "audio");
  const video = raw.filter((r) => r.track.kind === "video");
  audio.forEach((r, i) => (r.track.label = `A${audio.length - i}`));
  video.forEach((r, i) => (r.track.label = `V${i + 1}`));
  const labelByMltIndex = new Map<number, string>(raw.map((r) => [r.mltIndex, r.track.label]));
  labelByMltIndex.set(0, "black background");

  const compositions: Composition[] = children(seq, "transition")
    .filter((t) => !prop(t, "internal_added"))
    .map((t) => {
      const a = Number(prop(t, "a_track") ?? t.attrs.a_track ?? 0);
      const b = Number(prop(t, "b_track") ?? t.attrs.b_track ?? 0);
      return {
        service: prop(t, "kdenlive_id") ?? prop(t, "mlt_service") ?? "composition",
        aTrack: labelByMltIndex.get(a) ?? `track ${a}`,
        bTrack: labelByMltIndex.get(b) ?? `track ${b}`,
        start: parseTime(t.attrs.in ?? prop(t, "in"), fps),
        end: parseTime(t.attrs.out ?? prop(t, "out"), fps) + 1,
      };
    })
    .sort((x, y) => x.start - y.start);

  const tracks = [...[...video].reverse(), ...[...audio].reverse()].map((r) => r.track);
  const durationFrames = Math.max(0, ...tracks.flatMap((t) => t.clips.map((c) => c.end)));

  return {
    id: prop(seq, "kdenlive:uuid") ?? seq.attrs.id ?? "sequence",
    name: prop(seq, "kdenlive:clipname") || "Main timeline",
    tracks,
    compositions,
    guides: parseGuides(prop(seq, "kdenlive:sequenceproperties.guides")),
    durationFrames,
  };
}

// ---------------------------------------------------------------- formatting

export interface FormatOptions {
  fileName?: string;
  maxClipsPerTrack?: number;
}

export function formatProjectSummary(p: KdenliveProject, opts: FormatOptions = {}): string {
  const tc = (f: number) => formatTimecode(f, p.fps);
  const maxClips = opts.maxClipsPerTrack ?? 60;
  const out: string[] = [];
  const res = p.width && p.height ? `${p.width}x${p.height}` : "unknown resolution";
  const fpsStr = Number.isInteger(p.fps) ? String(p.fps) : p.fps.toFixed(3);
  out.push(
    `Project: ${opts.fileName ?? "(unnamed)"} — ${res} @ ${fpsStr} fps${p.kdenliveVersion ? ` (Kdenlive ${p.kdenliveVersion})` : ""}`,
  );
  out.push(`Timecodes below are HH:MM:SS:FF; clip ranges are [start → end).`);
  out.push("");

  out.push(`Project Bin (${p.binClips.length} items):`);
  for (const c of p.binClips) {
    const dur = c.durationFrames !== undefined && c.type !== "sequence" ? `, ${tc(c.durationFrames)}` : "";
    out.push(`  - ${c.name} [${c.type}${dur}]`);
  }
  if (p.binClips.length === 0) out.push("  (empty)");

  for (const s of p.sequences) {
    out.push("");
    const active = p.sequences.length > 1 && p.activeSequenceId === s.id ? " (active)" : "";
    out.push(`Timeline "${s.name}"${active} — length ${tc(s.durationFrames)}, ${s.tracks.length} tracks`);
    for (const t of s.tracks) {
      const flags = [t.muted && "muted", t.hidden && "hidden", t.locked && "locked"].filter(Boolean).join(", ");
      out.push(
        `  ${t.label}${t.name ? ` "${t.name}"` : ""} (${t.kind}${flags ? `, ${flags}` : ""}) — ${t.clips.length} clip(s), ${t.gaps.length} gap(s)${t.mixes.length ? `, ${t.mixes.length} mix(es)` : ""}${t.effects.length ? `, track effects: ${t.effects.join(", ")}` : ""}`,
      );
      type Row = { start: number; text: string };
      const rows: Row[] = [];
      for (const c of t.clips) {
        const extras = [
          c.speed !== undefined ? `speed ${Math.round(c.speed * 100)}%` : "",
          c.effects.length ? `effects: ${c.effects.join(", ")}` : "",
          c.mixLayer ? "mix layer" : "",
        ].filter(Boolean);
        rows.push({
          start: c.start,
          text: `${tc(c.start)} → ${tc(c.end)}  ${c.name}  (source ${tc(c.sourceIn)}–${tc(c.sourceOut)})${extras.length ? ` [${extras.join("; ")}]` : ""}`,
        });
      }
      for (const g of t.gaps) rows.push({ start: g.start, text: `${tc(g.start)} → ${tc(g.end)}  · gap (${tc(g.end - g.start)})` });
      for (const m of t.mixes) rows.push({ start: m.start, text: `${tc(m.start)} → ${tc(m.end)}  ⧖ mix: ${m.service}` });
      rows.sort((a, b) => a.start - b.start);
      for (const r of rows.slice(0, maxClips)) out.push(`      ${r.text}`);
      if (rows.length > maxClips) out.push(`      … ${rows.length - maxClips} more items not shown`);
    }
    if (s.compositions.length) {
      out.push(`  Compositions (${s.compositions.length}):`);
      for (const c of s.compositions) {
        out.push(`      ${tc(c.start)} → ${tc(c.end)}  ${c.service}: ${c.bTrack} over ${c.aTrack}`);
      }
    }
    if (s.guides.length) {
      out.push(`  Guides/markers:`);
      for (const g of s.guides) out.push(`      ${tc(g.frame)}  ${g.comment || "(no label)"}`);
    }
  }
  if (p.sequences.length === 0) {
    out.push("");
    out.push("No timeline found in this file.");
  }
  return out.join("\n");
}
