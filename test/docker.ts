import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  completion,
  containerArgs,
  exitWhenDrained,
  readLines,
  relayWorker,
  type RelayOptions,
} from "../src/docker.ts";
import { Workers } from "../src/workers.ts";

// Drive relayWorker with in-memory streams standing in for the container.
function harness(
  fetch: RelayOptions["fetch"],
  options: Partial<RelayOptions> = {},
) {
  const worker = { stdout: new PassThrough(), stdin: new PassThrough() };
  const host = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  const output: string[] = [];
  let fatal = 0;
  readLines(
    worker.stdin,
    1 << 20,
    (line) => frames.push(JSON.parse(line)),
    () => {},
  );
  readLines(
    host,
    1 << 20,
    (line) => output.push(line),
    () => {},
  );
  relayWorker(
    worker,
    host,
    { model: "local", url: "http://llama.test/v1", fetch, ...options },
    () => fatal++,
  );
  const send = (value: unknown) =>
    worker.stdout.write(
      "\t" + (typeof value === "string" ? value : JSON.stringify(value)) + "\n",
    );
  const ended = (id: number) =>
    until(() => frames.some((f) => f.id === id && Object.keys(f).length === 1));
  return { worker, frames, output, send, ended, fatal: () => fatal };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(5);
  }
  throw Error("condition not met");
}

const chat = { messages: [{ role: "user", content: "hi" }] };

function streamed(chunks: string[], hold?: AbortSignal) {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      if (!hold) return controller.close();
      await new Promise((resolve) => hold.addEventListener("abort", resolve));
      controller.error(hold.reason);
    },
  });
}

test("relay forwards Pi RPC lines and streams a pinned completion", async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const h = harness(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init!.body)) });
    return new Response(streamed(["data: a\n\n", "data: b\n\n"]));
  });
  h.worker.stdout.write('{"type":"response"}\n');
  h.send({
    id: 1,
    body: {
      ...chat,
      model: "other",
      tools: [{ type: "function", function: { name: "read" } }],
    },
  });
  await h.ended(1);
  assert.deepEqual(h.output, ['{"type":"response"}']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://llama.test/v1");
  assert.equal(calls[0].body.model, "local");
  assert.deepEqual(calls[0].body.tools, [
    { type: "function", function: { name: "read" } },
  ]);
  assert.deepEqual(h.frames[0], { id: 1, status: 200 });
  const text = h.frames
    .filter((f) => typeof f.data === "string")
    .map((f) => Buffer.from(f.data as string, "base64").toString())
    .join("");
  assert.equal(text, "data: a\n\ndata: b\n\n");
  assert.ok(!h.frames.some((f) => f.error));
});

test("relay accepts object or string tool_choice and rejects other shapes", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = harness(async (_url, init) => {
    calls.push(JSON.parse(String(init!.body)));
    return new Response(streamed(["ok"]));
  });
  const tools = [{ type: "function", function: { name: "read" } }];
  for (const tool_choice of [
    "auto",
    { type: "function", function: { name: "read" } },
  ])
    h.send({ id: 10, body: { ...chat, tools, tool_choice } });
  h.send({ id: 11, body: { ...chat, tools, tool_choice: 7 } });
  h.send({ id: 12, body: { ...chat, tools: [{ type: "function" }] } });
  for (const id of [10, 10, 11, 12]) await h.ended(id);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].tool_choice, "auto");
  assert.deepEqual(calls[1].tool_choice, {
    type: "function",
    function: { name: "read" },
  });
  for (const body of calls) assert.deepEqual(body.tools, tools);
  for (const id of [11, 12])
    assert.deepEqual(
      h.frames.filter((f) => f.id === id),
      [{ id, error: true }, { id }],
    );
});

test("relay survives malformed frames and rejects invalid bodies without fetching", async () => {
  let fetched = 0;
  const h = harness(async () => {
    fetched++;
    return new Response(streamed(["ok"]));
  });
  for (const bad of ["{not json", "null", "42", '{"id":"1"}', '{"id":1.5}'])
    h.send(bad);
  h.send({ id: 2, body: null });
  h.send({
    id: 3,
    body: { messages: [{ role: "user", content: [{ type: "image_url" }] }] },
  });
  h.send({ id: 8, body: { ...chat, tools: "not-a-list" } });
  h.send({ id: 9, body: { ...chat, tools: [42] } });
  await h.ended(2);
  await h.ended(3);
  await h.ended(8);
  await h.ended(9);
  assert.equal(fetched, 0);
  assert.deepEqual(h.frames, [
    { id: 2, error: true },
    { id: 2 },
    { id: 3, error: true },
    { id: 3 },
    { id: 8, error: true },
    { id: 8 },
    { id: 9, error: true },
    { id: 9 },
  ]);
  h.send({ id: 4, body: chat });
  await h.ended(4);
  assert.equal(fetched, 1);
  assert.equal(h.fatal(), 0);
});

test("relay reports upstream failures as errors", async () => {
  const h = harness(async () => new Response("busy", { status: 503 }));
  h.send({ id: 5, body: chat });
  await h.ended(5);
  assert.deepEqual(h.frames, [{ id: 5, error: true }, { id: 5 }]);
});

test("cancel aborts the upstream request without an error frame", async () => {
  let signal: AbortSignal | undefined;
  const h = harness(async (_url, init) => {
    signal = init!.signal!;
    return new Response(streamed(["partial"], signal));
  });
  h.send({ id: 6, body: chat });
  await until(() => h.frames.some((f) => f.data));
  h.send({ id: 6, cancel: true });
  await h.ended(6);
  assert.ok(signal!.aborted);
  assert.ok(!h.frames.some((f) => f.error));
});

test("idle timeout resets on each chunk and fires only when llama.cpp stalls", async () => {
  let signal: AbortSignal | undefined;
  const h = harness(
    async (_url, init) => {
      signal = init!.signal!;
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            // Stream for longer than idleMs in total, then stall.
            for (let i = 0; i < 6; i++) {
              controller.enqueue(new TextEncoder().encode(String(i)));
              await sleep(20);
            }
            await new Promise((resolve) =>
              signal!.addEventListener("abort", resolve),
            );
            controller.error(signal!.reason);
          },
        }),
      );
    },
    { idleMs: 60 },
  );
  h.send({ id: 7, body: chat });
  await h.ended(7);
  assert.equal(h.frames.filter((f) => f.data).length, 6);
  assert.deepEqual(h.frames.at(-2), { id: 7, error: true });
});

test("an overlong line from the container is fatal and is not buffered", async () => {
  const h = harness(async () => new Response(streamed([])), { maxLine: 1024 });
  h.worker.stdout.write("x".repeat(600));
  h.worker.stdout.write("x".repeat(600));
  await sleep(5);
  assert.equal(h.fatal(), 1);
  h.worker.stdout.write('{"type":"late"}\n');
  await sleep(5);
  assert.deepEqual(h.output, []);
});

test("readLines splits chunks and joins partial lines", async () => {
  const input = new PassThrough();
  const lines: string[] = [];
  readLines(
    input,
    8,
    (l) => lines.push(l),
    () => assert.fail("overflow"),
  );
  input.write("ab\ncd");
  input.write("ef\n\ngh");
  input.write("\n");
  await sleep(5);
  assert.deepEqual(lines, ["ab", "cdef", "", "gh"]);
});

test("launcher waits for buffered host output to drain before exiting", async () => {
  const exits: number[] = [];
  const original = process.exit;
  process.exit = ((code?: number) => {
    exits.push(code ?? 0);
  }) as typeof process.exit;
  // Slow sink: writes buffer up and drain only after the write completes.
  const out = new Writable({
    highWaterMark: 16,
    write(_chunk, _enc, done) {
      setTimeout(done, 20);
    },
  });
  try {
    out.write("x".repeat(4096));
    assert.ok(out.writableLength > 0);
    exitWhenDrained(0, out);
    await sleep(5);
    assert.deepEqual(exits, []);
    await once(out, "drain");
    assert.deepEqual(exits, [0]);
    exitWhenDrained(3, out);
    assert.deepEqual(exits, [0, 3]);
  } finally {
    process.exit = original;
  }
});

test("Docker isolates the worker and mounts only the two allowed directories", () => {
  const args = containerArgs("/repo", "/state/demo", "qwen4-35b", []);
  assert.deepEqual(
    args.flatMap((v, i) => (v === "--mount" ? [args[i + 1]] : [])),
    [
      "type=bind,src=/repo,dst=/project",
      "type=bind,src=/state/demo,dst=/worker",
    ],
  );
  for (const flag of [
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pull=never",
  ])
    assert.ok(args.includes(flag));
  assert.throws(() =>
    containerArgs("/repo,dst=/other", "/state/demo", "model", []),
  );
  assert.throws(() => containerArgs("/repo", "/state/demo", "--help", []));
});

test("model relay pins the model and accepts only text or tool history", () => {
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [] },
  ];
  const result = completion(
    { model: "other", messages, url: "other", headers: {}, stream: false },
    "local",
  );
  assert.equal(result.model, "local");
  assert.equal(result.stream, true);
  assert.equal(result.messages, messages);
  assert.ok(!("headers" in result || "url" in result));
  assert.throws(() =>
    completion(
      { messages: [{ role: "user", content: [{ type: "image_url" }] }] },
      "local",
    ),
  );
});

test(
  "Colima: real Pi, isolated project, local inference and resume",
  {
    skip: process.env.TEST_DOCKER !== "1" || process.platform !== "darwin",
    timeout: 180000,
  },
  async () => {
    const dir = mkdtempSync(join(homedir(), ".mapachik-test-"));
    const project = join(dir, "project");
    const state = join(dir, "state");
    mkdirSync(project);
    mkdirSync(state);
    writeFileSync(join(state, "private"), "sentinel");
    const w = new Workers(state, { demo: project }, "llama:qwen4-35b");
    try {
      assert.equal(await w.command("/start demo"), "Running demo");
      assert.equal(await w.command("/sessions"), "demo running");
      const client = w.active.get("demo")!;
      const probe = await client.bash(
        `test -w /project && test -w /worker && test ! -e /var/run/docker.sock && test ! -e '${state}/private' && test ! -e /sys/class/net/eth0 && python3 --version && git --version && echo isolated`,
      );
      assert.match(probe.output, /isolated/);
      await client.promptAndWait(
        "Without tools, reply with just MAPACHIK_OK.",
        undefined,
        120000,
      );
      assert.match(await w.command("/status demo"), /MAPACHIK_OK/);
      assert.equal(await w.command("/stop demo"), "Stopped demo");
      assert.equal(await w.command("/sessions"), "demo stopped");
      assert.equal(await w.command("/resume demo"), "Running demo");
      assert.match(await w.command("/status demo"), /MAPACHIK_OK/);
    } finally {
      await w.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
