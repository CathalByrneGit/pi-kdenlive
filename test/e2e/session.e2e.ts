/**
 * End-to-end check inside a real Pi agent session, driven by Pi's scripted "faux" model.
 * Run: node test/e2e/session.e2e.ts   (needs ffmpeg; overlay part needs python3 + PyQt6)
 *
 * Uses QT_QPA_PLATFORM=offscreen for the overlay and a fake screenshot command, so it runs headless.
 */
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { execFileSync } from "node:child_process";
import { mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const work = mkdtempSync(join(tmpdir(), "kdc-e2e-"));
copyFileSync(join(root, "test/fixtures/interview.kdenlive"), join(work, "interview.kdenlive"));

// Test media: a 4s clip and a fake 2560x1440 "desktop" screenshot.
execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=50:duration=4", "-f", "lavfi", "-i", "sine=duration=4", "-shortest", join(work, "clip.mp4")]);
const fakeDesktop = join(work, "desktop.png");
execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=2560x1440", "-frames:v", "1", fakeDesktop]);
process.env.KDENLIVE_COACH_SCREENSHOT_CMD = `cp '${fakeDesktop}' {file}`;
process.env.QT_QPA_PLATFORM = "offscreen";
process.env.KDENLIVE_COACH_OVERLAY_PORT = "47199";

const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
const seenSystemPrompts: string[] = [];
const toolResults: Record<string, unknown> = {};
const allResults = new Map<string, { toolName: string; details?: unknown; content?: unknown }>();

const capture = (ctx: { systemPrompt?: string; messages: unknown[] }) => {
  const msgs = ctx.messages as Array<{ role: string; toolName?: string; content?: unknown; sections?: Record<string, string> }>;
  // The system prompt arrives as structured sections on system messages (plus patches later on).
  const sys = msgs
    .filter((m) => m.role === "system")
    .map((m) => `${typeof m.content === "string" ? m.content : ""}\n${Object.entries(m.sections ?? {}).map(([k, v]) => `<${k}>${v}`).join("\n")}`)
    .join("\n");
  if (ctx.systemPrompt) seenSystemPrompts.push(ctx.systemPrompt);
  if (sys) seenSystemPrompts.push(sys);
  for (const m of msgs) {
    if (m.role === "toolResult" && m.toolName) {
      toolResults[m.toolName] = m;
      allResults.set(String((m as { toolCallId?: string }).toolCallId), m as never);
    }
  }
};

faux.setResponses([
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([
      fauxToolCall("read_kdenlive_project", {}),
      fauxToolCall("inspect_footage_frames", { videoPath: "clip.mp4", frameCount: 3 }),
    ]);
  },
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([fauxToolCall("capture_kdenlive_screen", {})]);
  },
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([fauxToolCall("capture_kdenlive_screen", { zoom: { x: 0, y: 0, w: 392, h: 220 }, grid: 50 })]);
  },
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([fauxToolCall("highlight_kdenlive_ui", { x: 100, y: 50, w: 40, h: 20, label: "Razor tool (X)" })]);
  },
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([fauxToolCall("highlight_kdenlive_ui", { clear: true })]);
  },
  (ctx) => {
    capture(ctx as never);
    return fauxAssistantMessage([fauxText("🎬 The Edit Concept: J-cut!")]);
  },
]);

const loader = new DefaultResourceLoader({
  cwd: work,
  agentDir: join(work, ".agent"),
  additionalExtensionPaths: [root],
  extensionFactories: [(pi) => pi.registerProvider(faux.provider)],
});
await loader.reload();
const { session } = await createAgentSession({
  cwd: work,
  agentDir: join(work, ".agent"),
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(),
  model: faux.getModel(),
});
await session.bindExtensions({});

try {
  await session.prompt("How do I make the next person start talking early?");

  const sys = seenSystemPrompts[0] ?? "";
  assert.match(sys, /<kdenlive_mentor>/, "mentor persona section injected (auto-enabled by .kdenlive in cwd)");
  assert.match(sys, /Golden Rule/);

  const text = (name: string) =>
    JSON.stringify((toolResults[name] as { content?: unknown })?.content ?? toolResults[name] ?? "missing");
  const project = text("read_kdenlive_project");
  assert.match(project, /Interview cut/, project);
  assert.match(project, /V2 \\"B-roll\\"/);

  const frames = toolResults.inspect_footage_frames as { content: Array<{ type: string; text?: string }> };
  assert.equal(frames.content.filter((c) => c.type === "image").length, 3, JSON.stringify(frames).slice(0, 400));
  assert.match(frames.content[0].text ?? "", /1280x720, 50 fps/);

  const drawn = [...allResults.values()].find(
    (r) => r.toolName === "highlight_kdenlive_ui" && (r.details as { cleared?: boolean })?.cleared === false,
  );
  if (!drawn) console.log([...allResults.values()].filter((r) => r.toolName === "highlight_kdenlive_ui").map((r) => JSON.stringify(r).slice(0, 500)));
  assert.ok(drawn, "a highlight was drawn");
  const box = (drawn!.details as { boxes: Array<{ x: number; y: number; w: number; h: number }> }).boxes[0];
  // shot-2 is the top-left 640x360 desktop px of a 2560x1440 desktop, enlarged to ~1000x560 for the model:
  // 100px in it = 64 desktop px = 0.025 of the width.
  assert.match(text("capture_kdenlive_screen"), /shot-2: 1000x56\d px/);
  assert.ok(Math.abs(box.x - 64 / 2560) < 1e-3 && Math.abs(box.w - 25.6 / 2560) < 1e-3, JSON.stringify(box));
  const hl = text("highlight_kdenlive_ui");
  assert.match(hl, /Cleared/, hl);
  console.log("highlight result (last):", hl.slice(0, 200));
  console.log("capture result (last):", text("capture_kdenlive_screen").slice(0, 300));
  console.log("E2E OK");
} finally {
  // Stop the overlay we started.
  const { overlayQuit } = await import("../../src/overlay-client.ts");
  await overlayQuit();
  session.dispose();
}
