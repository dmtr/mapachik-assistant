import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Schedule, next, truncate } from "../src/schedule.ts";
import { Workers } from "../src/workers.ts";
import { delivery } from "../src/simplex.ts";
import { clock } from "../src/clock.ts";
import type { RpcClient } from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "scheduler-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const noop = async () => assert.fail("Unexpected model call");

test("calendar, DST, interval anchoring", () => {
  const zone = "America/New_York";
  assert.equal(next("every 2h", zone, 7500000, 0), 14400000);
  assert.equal(
    next("daily 02:30", zone, Date.parse("2026-03-08T05:00Z")),
    Date.parse("2026-03-08T07:30Z"),
  );
  assert.equal(
    next("weekly sunday 01:30", zone, Date.parse("2026-11-01T05:30Z")),
    Date.parse("2026-11-08T06:30Z"),
  );
  assert.throws(() => next("every 0m", zone, 0));
});

test("durable timer wakes after restart and self-heals if aborted", async () => {
  const path = join(dir, "clock.sqlite");
  let count = 0;
  const start = () => clock(path, () => count++, 80);
  let close = await start();
  await delay(120);
  await close();
  const before = count;
  assert.ok(before > 0);
  await delay(120);
  close = await start();
  await delay(110);
  await close();
  assert.ok(count > before);

  // Abort the underlying timer task to verify clock() recreates it on restart.
  const h = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: createModels(), registry: createRegistry() },
    ctx,
  );
  const live = await h.inspect(ctx);
  for (const t of live.tasks) await h.abortTask(t.record.id, ctx);
  await h.waitForIdle(ctx);
  await h.close(ctx);

  const afterAbort = count;
  close = await start();
  await delay(110);
  await close();
  assert.ok(count > afterAbort);
});

test("schedule controls, one catch-up, delivery survives restart", async () => {
  const path = join(dir, "s.sqlite");
  let s = new Schedule(path, {}, "UTC");
  assert.match(
    s.command("/schedule daily 10:00 pi unknown test", 0)!,
    /configured/,
  );
  assert.match(s.command("/schedule every 1m remind   ", 0)!, /Use \/schedule/);
  s.command("/schedule every 1m remind Water", 0);
  assert.equal(s.command("/resume-task 1", 1), "#1 is not paused.");
  assert.match(s.command("/tasks")!, /^#1 every 1m remind Water — /);
  s.command("/pause 1", 1);
  s.tick(noop, 70000);
  assert.equal(s.message(), undefined);
  s.command("/resume-task 1", 70000);
  s.tick(noop, 600000);
  s.tick(noop, 600001);
  await Promise.all(s.pending);
  assert.match(s.command("/tasks")!, /00:10/);
  s.db.close();
  s = new Schedule(path, {}, "UTC");
  assert.match(s.message()!.text, /Water/);
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    send: (line: string) => sent.push(JSON.parse(line).corrId),
  } as unknown as WebSocket;
  const a = delivery(socket, 5, s);
  a.flush(0);
  a.flush(5);
  assert.equal(sent.length, 1);
  const b = delivery(socket, 5, s);
  b.flush(59999);
  assert.equal(sent.length, 1);
  b.flush(60000);
  b.response({ corrId: sent[0], resp: { type: "newChatItems" } }, 60001);
  assert.ok(s.message(180000));
  b.response({ corrId: sent[1], resp: { type: "newChatItems" } }, 60001);
  assert.equal(s.message(180000), undefined);
  s.command("/delete-task 1");
  assert.equal(s.command("/tasks"), "No schedules.");
  s.db.close();
});

test("surrogate-safe truncation, closing-socket ack, and pruning", () => {
  const s = new Schedule(":memory:", {}, "UTC");
  const tricky = "a".repeat(2999) + "😀" + "tail";
  assert.ok(truncate(tricky, 3000).isWellFormed());
  s.db
    .prepare(
      "INSERT INTO runs(job,started,state,result,sent) VALUES(1,1,'done',?,0),(2,2,'done','second',0)",
    )
    .run(tricky);
  const first = s.message(0)!;
  assert.ok(first.text.isWellFormed());

  // Valid in-flight ack received while socket is closing still settles the run.
  const { socket, sent } = fakeSocket();
  const d = delivery(socket, 5, s);
  d.flush(0);
  (socket as unknown as { readyState: number }).readyState = 2;
  d.response({ corrId: sent[0].corrId, resp: accepted }, 1);
  assert.equal(
    s.db.prepare("SELECT sent, notification FROM runs WHERE id=1").get()?.sent,
    1,
  );
  assert.match(s.message(1)!.text, /second/);

  // Pruning trims older sent runs while preserving unsent ones.
  s.prune(1);
  assert.match(s.message(1)!.text, /second/);
  const remaining = s.db.prepare("SELECT id FROM runs").all();
  assert.equal(remaining.length, 1);
  s.db.close();
});

test("no overlap, no command execution from results, no replay after crash", async () => {
  const s = new Schedule(":memory:", { demo: dir });
  s.command("/schedule every 1m pi demo do work", 0);
  s.command("/run 1", 1);
  let calls = 0;
  const work = async () => {
    calls++;
    return {
      state: "done" as const,
      text: "/schedule daily 10:00 remind surprise",
    };
  };
  s.tick(work, 1);
  s.tick(work, 60000);
  await Promise.all(s.pending);
  assert.equal(calls, 1);
  assert.equal(s.db.prepare("select * from jobs").all().length, 1);
  s.db.exec("INSERT INTO runs(job,state,started) VALUES(1,'running',61000)");
  s.recover();
  s.tick(work, 62000);
  assert.match(s.command("/task 1")!, /uncertain/);
  assert.equal(calls, 1);
  s.db.close();
});

test("delegate only to idle workers, wait for the fresh answer", async () => {
  const w = new Workers(dir, { demo: dir });
  const run = () => w.delegate("demo", "do work", new AbortController().signal);
  assert.match((await run()).text, /stopped/);
  let busy = true,
    calls = 0;
  let notify: (e: unknown) => void;
  w.active.set("demo", {
    getState: async () => ({ isStreaming: busy }),
    onEvent: (cb: typeof notify) => {
      notify = cb;
      return () => {};
    },
    prompt: async () => {
      calls++;
      notify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "tests passed" }],
        },
      });
      notify({ type: "agent_settled" });
      return "started";
    },
    stop: async () => {},
  } as unknown as RpcClient);
  assert.match((await run()).text, /busy/);
  busy = false;
  const [a, b] = await Promise.all([run(), run()]);
  assert.match(a.text, /tests passed/);
  assert.equal(b.state, "skipped");
  assert.equal(calls, 1);
});

test("delegate evicts idle and mid-turn crashed workers promptly", async () => {
  const w = new Workers(dir, { demo: dir });
  // Worker already dead before prompt is skipped and evicted.
  w.active.set("demo", {
    getState: async () => {
      throw new Error("Agent process exited (code=1 signal=null)");
    },
    stop: async () => {},
  } as unknown as RpcClient);
  const idleDead = await w.delegate(
    "demo",
    "do work",
    new AbortController().signal,
  );
  assert.equal(idleDead.state, "skipped");
  assert.match(idleDead.text, /stopped/);
  assert.equal(w.active.has("demo"), false);

  // Worker crashes mid-turn: health check detects exit promptly instead of hanging 1 hour.
  let stateCalls = 0;
  w.active.set("demo", {
    getState: async () => {
      stateCalls++;
      if (stateCalls > 1)
        throw new Error("Agent process exited (code=137 signal=SIGKILL)");
      return {
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      };
    },
    onEvent: () => () => {},
    prompt: async () => "started",
    stop: async () => {},
  } as unknown as RpcClient);
  const midCrash = await w.delegate(
    "demo",
    "do work",
    new AbortController().signal,
    20,
  );
  assert.equal(midCrash.state, "uncertain");
  assert.equal(w.active.has("demo"), false);
});

function fakeSocket() {
  const sent: { corrId: string; cmd: string }[] = [];
  const socket = {
    readyState: 1,
    send: (line: string) => sent.push(JSON.parse(line)),
  } as unknown as WebSocket;
  return { sent, socket };
}
const accepted = { type: "newChatItems" };

test("rejected A yields to B and backs off across restart", async () => {
  const path = join(dir, "fair.sqlite");
  let s = new Schedule(path, {}, "UTC");
  for (const body of ["Alpha", "Beta"])
    s.command("/schedule every 1m remind " + body, 0);
  s.tick(noop, 60000);
  await Promise.all(s.pending);
  const { socket, sent } = fakeSocket();
  let out = delivery(socket, 5, s);
  out.flush(60000);
  assert.match(sent[0].cmd, /Alpha/);
  out.response({ corrId: sent[0].corrId, resp: { type: "error" } }, 60001);
  out.flush(61000);
  assert.match(sent[1].cmd, /Beta/);
  out.response({ corrId: sent[0].corrId, resp: accepted }, 61001);
  assert.equal(
    s.db.prepare("SELECT count(*) n FROM runs WHERE sent=1").get()?.n,
    0,
  );
  out.response({ corrId: sent[1].corrId, resp: accepted }, 61002);
  s.db.close();
  s = new Schedule(path, {});
  assert.deepEqual(
    s.db
      .prepare("SELECT notification FROM runs ORDER BY id")
      .all()
      .map((r) => r.notification),
    ["rejected", "accepted"],
  );
  out = delivery(socket, 5, s);
  out.flush(119999);
  assert.equal(sent.length, 2);
  out.flush(120000);
  assert.match(sent[2].cmd, /Alpha/);
  out.response({ corrId: sent[0].corrId, resp: accepted }, 120001);
  assert.equal(s.message(239999), undefined);
  assert.equal(s.message(240000)?.attempts, 2);
  out.response({ corrId: sent[2].corrId, resp: accepted }, 120002);
  assert.equal(s.message(240000), undefined);
  s.db.close();
});

test("legacy outbox migrates, ignores expired responses and survives send errors", () => {
  const path = join(dir, "legacy.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE runs(id INTEGER PRIMARY KEY,job INTEGER,started INTEGER,state TEXT,result TEXT,sent INTEGER DEFAULT 0);
    INSERT INTO runs VALUES(1,1,0,'done','Old',1),(2,2,1,'done','Alpha',0),(3,3,2,'done','Beta',0)`);
  db.close();
  const s = new Schedule(path, {});
  const { socket, sent } = fakeSocket();
  const out = delivery(socket, 5, s);
  out.flush(0);
  assert.match(sent[0].cmd, /Alpha/);
  out.flush(29999);
  assert.equal(sent.length, 1);
  out.response({ corrId: sent[0].corrId, resp: accepted }, 30000);
  out.flush(30000);
  assert.match(sent[1].cmd, /Beta/);
  out.response({ corrId: sent[1].corrId, resp: accepted }, 30001);
  assert.equal(s.message(60000)?.id, 2);
  socket.send = () => {
    throw Error("sensitive details");
  };
  out.flush(60000);
  assert.equal(
    s.db.prepare("SELECT notification FROM runs WHERE id=2").get()
      ?.notification,
    "send_error",
  );
  assert.equal(s.message(179999), undefined);
  s.db.close();
});
