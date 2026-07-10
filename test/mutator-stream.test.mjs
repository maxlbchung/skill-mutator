// Guards the stream-json sink that fixes the "buffered claude -p → empty transcript → watchdog kills a
// working mutation" failure. makeStreamSink must (1) render a GROWING transcript from the event stream so
// the watchdog stays fed, and (2) recover the final assistant text for the {summary,reasoning} contract —
// including when we're killed before the terminal result event. Validated against a REAL eval stream.jsonl.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeStreamSink } from "../agents/claude-mutator.mjs";

function findStreamFile(root = "data/evals") {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name === "stream.jsonl") return full;
    }
  }
  return null;
}

test("makeStreamSink: real stream-json → growing transcript + finalText == result event", () => {
  const f = findStreamFile();
  if (!f) { console.log("  (no stream.jsonl sample on disk — skipping the real-data case)"); return; }
  const raw = fs.readFileSync(f, "utf-8");
  const resultEvt = raw.split(/\r?\n/).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).find((o) => o.type === "result" && typeof o.result === "string");

  const writes = [];
  const sink = makeStreamSink((s) => writes.push(s));
  for (let i = 0; i < raw.length; i += 64) sink.feed(raw.slice(i, i + 64)); // awkward chunks exercise mid-line buffering
  sink.flush();

  assert.ok(writes.length > 3, "the transcript grew across many events (keeps the watchdog fed)");
  assert.ok(sink.finalText().length > 0, "finalText is non-empty");
  if (resultEvt) assert.equal(sink.finalText(), resultEvt.result, "finalText == the result event's .result");
});

test("makeStreamSink: trailing {summary,reasoning} JSON is recoverable from the result text", () => {
  const sink = makeStreamSink(() => {});
  sink.feed('{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"deciding"}]}}\n');
  sink.feed('{"type":"result","subtype":"success","result":"Prose then...\\n{\\"summary\\":\\"x\\",\\"reasoning\\":\\"y\\"}","duration_ms":1000,"num_turns":2}\n');
  sink.flush();
  const m = sink.finalText().trim().match(/\{[\s\S]*\}\s*$/);
  assert.deepEqual(JSON.parse(m[0]), { summary: "x", reasoning: "y" });
});

test("makeStreamSink: robust to non-JSON noise and lines split across chunks", () => {
  const sink = makeStreamSink(() => {});
  sink.feed("not json at all\n");
  sink.feed('{"type":"assistant","message":{"content":[{"type":"text","text":"hello ');
  sink.feed('world"}]}}\n');
  sink.feed('{"type":"result","subtype":"success","result":"final"}\n');
  sink.flush();
  assert.equal(sink.finalText(), "final");
});

test("makeStreamSink: finalText falls back to the last assistant text when killed before the result event", () => {
  const sink = makeStreamSink(() => {});
  sink.feed('{"type":"assistant","message":{"content":[{"type":"text","text":"partial answer"}]}}\n');
  sink.flush(); // no result event — as if the launcher force-killed the run
  assert.equal(sink.finalText(), "partial answer");
});

test("makeStreamSink: thinking_tokens keep-alives are throttled (fed, not flooded)", () => {
  const writes = [];
  const sink = makeStreamSink((s) => writes.push(s));
  // many thinking_tokens in a tight burst should collapse to at most a couple of progress lines
  for (let i = 1; i <= 50; i++) sink.feed(`{"type":"system","subtype":"thinking_tokens","estimated_tokens":${i}}\n`);
  sink.flush();
  const thinkLines = writes.filter((w) => w.includes("[thinking…"));
  assert.ok(thinkLines.length <= 2, `throttled thinking lines (got ${thinkLines.length})`);
});
