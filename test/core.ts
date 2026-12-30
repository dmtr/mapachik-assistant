import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RpcClient } from "@earendil-works/pi-coding-agent";
import { chunkText, incoming } from "../src/simplex.ts";
import { openAgent } from "../src/agent.ts";
import { Workers, validateWorkerPaths } from "../src/workers.ts";

const dir = mkdtempSync(join(tmpdir(), "mapachik-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("only incoming direct owner messages and safe chunking", () => {
  const packet = JSON.stringify({
    resp: {
      type: "newChatItems",
      user: { userId: 2 },
      chatItems: ["rcvMsgContent", "sndMsgContent"].map((type) => ({
        chatInfo: { type: "direct", contact: { contactId: 5 } },
        chatItem: {
          content: { type, msgContent: { type: "text", text: "/sessions" } },
        },
      })),
    },
  });
  assert.deepEqual(incoming(packet, 2, 5), ["/sessions"]);
  assert.deepEqual(incoming(packet, 2, 6), []);
  assert.deepEqual(incoming(packet, 1, 5), []);
  assert.deepEqual(
    incoming(
      JSON.stringify({
        resp: { type: "newChatItems", user: { userId: 2 }, chatItems: null },
      }),
      2,
      5,
    ),
    [],
  );
  const emojiBoundary = "a".repeat(9) + "😀" + "b".repeat(5);
  const parts = chunkText(emojiBoundary, 10);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.isWellFormed()));
  assert.equal(parts.join(""), emojiBoundary);
});

test("reopen durable SQLite with and without resume", async () => {
  for (let i = 0; i < 2; i++)
    await (
      await openAgent(join(dir, "db.sqlite"), "gpt-4.1-mini", "Test", {
        resume: i === 0,
      })
    ).close();
});

test("validateWorkerPaths rejects unsafe overlaps and mounts", () => {
  const base = join(dir, "paths");
  const project = join(base, "project");
  const state = join(base, "state");
  const code = join(base, "code");
  const runtime = join(base, "runtime");
  const nodeBin = join(runtime, "node");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(code, "node_modules"), { recursive: true });
  mkdirSync(runtime, { recursive: true });
  writeFileSync(nodeBin, "");
  assert.doesNotThrow(() => validateWorkerPaths(project, state, code, nodeBin));
  // Node binary inside project would be shadowed as writable.
  assert.throws(
    () => validateWorkerPaths(base, state, code, nodeBin),
    /installation and Node runtime/,
  );
  assert.throws(
    () => validateWorkerPaths(runtime, state, code, nodeBin),
    /installation and Node runtime/,
  );
  assert.throws(
    () => validateWorkerPaths(code, state, code, nodeBin),
    /installation and Node runtime/,
  );
  assert.throws(
    () =>
      validateWorkerPaths(project, join(code, "node_modules"), code, nodeBin),
    /installation and Node runtime/,
  );
  assert.throws(
    () => validateWorkerPaths(state, state, code, nodeBin),
    /outside Mapachik storage/,
  );
  // Keep the installation, executable and state outside /tmp so only the
  // mount restriction matches, even when the test fixtures live under /tmp.
  assert.throws(
    () => validateWorkerPaths("/tmp", "/var", "/bin", "/bin/sh"),
    /outside Mapachik storage/,
  );
});

test("worker session rejects dangling and live symlinks", async () => {
  const state = join(dir, "symlink-state");
  const project = join(dir, "symlink-project");
  mkdirSync(join(state, "workers", "demo"), { recursive: true });
  mkdirSync(project, { recursive: true });
  const w = new Workers(state, { demo: project });
  const session = join(state, "workers", "demo", "session.jsonl");
  symlinkSync(join(dir, "does-not-exist"), session);
  await assert.rejects(() => w.command("/start demo"), /Invalid session/);
  await assert.rejects(() => w.command("/resume demo"), /Invalid session/);
  rmSync(session);
  const legacy = join(state, "demo.jsonl");
  symlinkSync(join(dir, "does-not-exist"), legacy);
  await assert.rejects(() => w.command("/start demo"), /Invalid session/);
});

test("worker commands validate order, preserve ask newlines, and evict dead workers", async () => {
  const state = join(dir, "cmd-state");
  const project = join(dir, "cmd-project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  const w = new Workers(state, { demo: project });
  assert.equal(await w.command("/help"), "Unknown command.");
  assert.equal(await w.command("/start missing"), "Unknown project.");
  let received = "";
  let stopCalls = 0;
  let dead = false;
  let compacting = false;
  w.active.set("demo", {
    getState: async () => {
      if (dead) throw new Error("Agent process exited (code=1 signal=null)");
      return {
        isStreaming: false,
        isCompacting: compacting,
        pendingMessageCount: 0,
      };
    },
    getLastAssistantText: async () => "ready",
    prompt: async (text: string) => {
      if (dead) throw new Error("Agent process stdin is not writable");
      received = text;
      return "queued";
    },
    abort: async () => {
      if (dead) throw new Error("Agent process exited (code=1 signal=null)");
    },
    stop: async () => {
      stopCalls++;
    },
  } as unknown as RpcClient);

  assert.equal(
    await w.command("/ask demo line 1\n  line 2"),
    "Queued. Use /status demo",
  );
  assert.equal(received, "line 1\n  line 2");
  assert.equal(await w.command("/ask demo"), "Usage: /ask <project> <prompt>");
  compacting = true;
  assert.equal(await w.command("/status demo"), "Working");
  compacting = false;
  assert.equal(await w.command("/status demo"), "ready");

  dead = true;
  assert.equal(await w.command("/status demo"), "Project is stopped.");
  assert.equal(w.active.has("demo"), false);
  assert.equal(stopCalls, 1);

  // Stopping an already-dead worker still succeeds and cleans up.
  w.active.set("demo", {
    abort: async () => {
      throw new Error("Agent process exited (code=1 signal=null)");
    },
    stop: async () => {
      stopCalls++;
    },
  } as unknown as RpcClient);
  assert.equal(await w.command("/stop demo"), "Stopped demo");
  assert.equal(w.active.has("demo"), false);
  assert.equal(stopCalls, 2);
});

test("/sessions reports each worker's state, bounded by a timeout", async () => {
  assert.equal(
    await new Workers(dir, {}).command("/sessions"),
    "No projects configured.",
  );
  const names = ["idle", "busy", "booting", "off", "flaky", "stuck", "dead"];
  const w = new Workers(dir, Object.fromEntries(names.map((n) => [n, dir])));
  w.stateTimeoutMs = 20;
  let stopped = 0;
  const worker = (getState: () => Promise<unknown>) =>
    ({
      getState,
      stop: async () => {
        stopped++;
      },
    }) as unknown as RpcClient;
  const state = (pendingMessageCount: number) => async () => ({
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount,
  });
  w.active.set("idle", worker(state(0)));
  w.active.set("busy", worker(state(1)));
  w.reserved.add("booting");
  w.active.set(
    "flaky",
    worker(async () => {
      throw Error("Timeout waiting for response to get_state");
    }),
  );
  w.active.set(
    "stuck",
    worker(() => new Promise(() => {})),
  );
  w.active.set(
    "dead",
    worker(async () => {
      throw Error("Agent process exited (code=1 signal=null)");
    }),
  );
  const started = Date.now();
  assert.equal(
    await w.command("/sessions"),
    [
      "idle running",
      "busy working",
      "booting starting",
      "off stopped",
      "flaky unavailable",
      "stuck unavailable",
      "dead stopped",
    ].join("\n"),
  );
  assert.ok(Date.now() - started < 1000);
  // Only the dead worker is evicted; unresponsive ones are left for /stop.
  assert.equal(stopped, 1);
  assert.deepEqual([...w.active.keys()], ["idle", "busy", "flaky", "stuck"]);
});

test("real Pi RPC lifecycle", { skip: !process.env.TEST_RPC }, async () => {
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  mkdirSync(join(dir, "project"));
  mkdirSync(join(dir, "state"));
  const w = new Workers(join(dir, "state"), { demo: join(dir, "project") });
  try {
    assert.equal(await w.command("/start demo"), "Running demo");
    const sentinel = join(dir, "state", "schedules.sqlite");
    writeFileSync(sentinel, "private");
    const probe = await w.active
      .get("demo")!
      .bash("test ! -e " + sentinel + ' && test -w "$PWD" && echo isolated');
    assert.match(probe.output, /isolated/);
    assert.equal(await w.command("/stop demo"), "Stopped demo");
    writeFileSync(
      join(dir, "state", "workers", "demo", "session.jsonl"),
      JSON.stringify({
        type: "session",
        version: 3,
        id: crypto.randomUUID(),
        cwd: join(dir, "project"),
        timestamp: new Date().toISOString(),
      }) + "\n",
    );
    assert.equal(await w.command("/resume demo"), "Running demo");
    assert.equal(await w.command("/status demo"), "Idle");
  } finally {
    await w.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
