import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatProjectSummary, formatTimecode, parseKdenliveProject, parseTime } from "../src/kdenlive-project.ts";
import { parseXml, prop } from "../src/xml.ts";

const fixture = readFileSync(new URL("./fixtures/interview.kdenlive", import.meta.url), "utf8");

test("parseTime handles clock, SMPTE and frame values", () => {
  assert.equal(parseTime("00:00:01.000", 25), 25);
  assert.equal(parseTime("00:00:04.960", 25), 124);
  assert.equal(parseTime("00:01:00:12", 25), 1512);
  assert.equal(parseTime("250", 25), 250);
  assert.equal(parseTime(undefined, 25), 0);
});

test("formatTimecode round-trips", () => {
  assert.equal(formatTimecode(1512, 25), "00:01:00:12");
  assert.equal(formatTimecode(0, 29.97), "00:00:00:00");
});

test("xml parser decodes entities and properties", () => {
  const doc = parseXml(`<?xml version="1.0"?><a><!-- c --><property name="x">A &amp; B &#65;</property><b k='v &lt;'/></a>`);
  const a = doc.children[0];
  assert.equal(prop(a, "x"), "A & B A");
  assert.equal(a.children[1].attrs.k, "v <");
});

test("parses profile, bin and sequence", () => {
  const p = parseKdenliveProject(fixture);
  assert.equal(p.fps, 25);
  assert.equal(p.width, 1920);
  assert.equal(p.kdenliveVersion, "25.08.3");
  assert.deepEqual(
    p.binClips.map((c) => [c.name, c.type]),
    [
      ["interview_a.mp4", "av"],
      ["city_broll.mov", "av"],
      ["White flash", "color"],
      ["Interview cut", "sequence"],
    ],
  );
  assert.equal(p.sequences.length, 1, "wrapper tractor must not count as a sequence");
  const s = p.sequences[0];
  assert.equal(s.name, "Interview cut");
  assert.deepEqual(
    s.tracks.map((t) => `${t.label}:${t.name}`),
    ["V2:B-roll", "V1:Main", "A1:Dialogue", "A2:Music"],
  );
});

test("track details: clips, gaps, mixes, speed, flags", () => {
  const s = parseKdenliveProject(fixture).sequences[0];
  const [v2, v1, a1, a2] = s.tracks;

  assert.equal(v2.locked, true);
  assert.equal(v2.clips[0].speed, 0.5);
  assert.deepEqual(v2.gaps, [
    { start: 0, end: 75 },
    { start: 125, end: 175 },
  ]);

  assert.equal(v1.clips.length, 3);
  assert.equal(v1.mixes.length, 1);
  assert.equal(v1.mixes[0].service, "dissolve");
  assert.deepEqual(v1.clips[2].effects, ["transform"]);
  assert.equal(v1.clips.find((c) => c.mixLayer)?.name, "White flash");

  // J-cut: dialogue audio starts 5 frames before its video.
  assert.equal(a1.clips[0].start, 20);
  assert.equal(v1.clips[0].start, 25);
  assert.deepEqual(a1.effects, [], "internal volume + audiolevel filters are hidden");
  assert.deepEqual(a1.clips[0].effects, ["fadein"]);

  assert.equal(a2.muted, true);
  assert.equal(a1.muted, false);

  assert.deepEqual(s.compositions, [{ service: "qtblend", aTrack: "V1", bTrack: "V2", start: 75, end: 125 }]);
  assert.deepEqual(s.guides.map((g) => g.comment), ["Hook", "Act 2"]);
  assert.equal(s.durationFrames, 275);
});

test("summary text mentions the important bits", () => {
  const text = formatProjectSummary(parseKdenliveProject(fixture), { fileName: "interview.kdenlive" });
  assert.match(text, /1920x1080 @ 25 fps/);
  assert.match(text, /V2 "B-roll" \(video, locked\)/);
  assert.match(text, /A2 "Music" \(audio, muted\)/);
  assert.match(text, /speed 50%/);
  assert.match(text, /qtblend: V2 over V1/);
  assert.match(text, /00:00:06:00  Act 2/);
});

test("rejects non-MLT input", () => {
  assert.throws(() => parseKdenliveProject("<html></html>"), /missing <mlt>/);
});
