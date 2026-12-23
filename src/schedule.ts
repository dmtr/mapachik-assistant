import { Temporal } from "@js-temporal/polyfill";
import { DatabaseSync } from "node:sqlite";

const days = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

export function truncate(text: string, max: number) {
  return text.slice(0, max).toWellFormed();
}

export function next(
  spec: string,
  zone: string,
  after: number,
  anchor = after,
) {
  const interval = /^every ([1-9]\d{0,4})([mhd])$/.exec(spec);
  if (interval) {
    const period =
      Number(interval[1]) * { m: 60000, h: 3600000, d: 86400000 }[interval[2]]!;
    return anchor + (Math.floor((after - anchor) / period) + 1) * period;
  }
  const calendar = /^(daily|weekly ([a-z]+)) ([01]\d|2[0-3]):([0-5]\d)$/.exec(
    spec,
  );
  if (!calendar || (calendar[2] && !days.includes(calendar[2])))
    throw Error("Use every 30m, daily 09:00 or weekly monday 09:00.");
  const date = Temporal.Instant.fromEpochMilliseconds(after)
    .toZonedDateTimeISO(zone)
    .toPlainDate();
  for (let i = 0; i <= 7; i++) {
    const day = date.add({ days: i });
    if (calendar[2] && day.dayOfWeek !== days.indexOf(calendar[2]) + 1)
      continue;
    const at = day.toZonedDateTime({
      timeZone: zone,
      plainTime: calendar[3] + ":" + calendar[4],
    }).epochMilliseconds;
    if (at > after) return at;
  }
  throw Error("Invalid date");
}
type Job = {
  id: number;
  spec: string;
  kind: "remind" | "prompt" | "pi";
  project: string;
  body: string;
  due: number;
  paused: number;
  manual: number;
};
export type Outcome = {
  state: "done" | "skipped" | "failed" | "uncertain";
  text: string;
};
export class Schedule {
  db: DatabaseSync;
  zone: string;
  projects: Record<string, string>;
  pending = new Set<Promise<void>>();
  constructor(
    path: string,
    projects: Record<string, string>,
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {
    this.zone = new Intl.DateTimeFormat("en", {
      timeZone: zone,
    }).resolvedOptions().timeZone;
    this.projects = projects;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY AUTOINCREMENT,spec TEXT,kind TEXT,project TEXT,body TEXT,due INTEGER,paused INTEGER DEFAULT 0,manual INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY,job INTEGER,started INTEGER,state TEXT,result TEXT,sent INTEGER DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,notification TEXT);
 CREATE INDEX IF NOT EXISTS unsent ON runs(id) WHERE sent=0;
 CREATE UNIQUE INDEX IF NOT EXISTS one_active ON runs(job) WHERE state='running';`);
    const columns = this.db.prepare("PRAGMA table_info(runs)").all() as Array<{
      name: string;
    }>;
    for (const [name, type] of Object.entries({
      attempts: "INTEGER NOT NULL DEFAULT 0",
      retry_at: "INTEGER NOT NULL DEFAULT 0",
      notification: "TEXT",
    })) {
      if (!columns.some((column) => column.name === name))
        this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
    }
    this.db.exec("UPDATE runs SET attempts=0 WHERE attempts IS NULL");
  }
  recover() {
    this.db.exec(
      "UPDATE runs SET state='uncertain', result='Interrupted. Check progress before running again.' WHERE state='running'",
    );
    this.prune();
  }
  prune(keep = 1000) {
    this.db
      .prepare(
        "DELETE FROM runs WHERE sent!=0 AND state!='running' AND id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT ?)",
      )
      .run(keep);
  }
  command(line: string, now = Date.now()) {
    const [cmd, arg, ...rest] = line.split(/\s+/);
    if (cmd === "/schedule") {
      const match =
        /^\/schedule\s+(.+?)\s+(remind|prompt|pi)\s+([\s\S]+)$/.exec(line);
      if (!match) return "Use /schedule every 30m remind Take a break";
      const [, spec, kind, content] = match;
      const project = kind === "pi" ? content.split(/\s/)[0] : "";
      const body = content.slice(project.length).trim();
      if (kind !== "pi" && !body)
        return "Use /schedule every 30m remind Take a break";
      if (
        kind === "pi" &&
        (!body ||
          !/^[\w-]+$/.test(project) ||
          !Object.hasOwn(this.projects, project) ||
          body.startsWith("/"))
      )
        return "Specify a configured project and a plain Pi prompt.";
      let due;
      try {
        due = next(spec, this.zone, now);
      } catch (e) {
        return (e as Error).message;
      }
      const r = this.db
        .prepare(
          "INSERT INTO jobs(spec,kind,project,body,due) VALUES(?,?,?,?,?)",
        )
        .run(spec, kind, project, body, due);
      return "Scheduled #" + r.lastInsertRowid + " for " + this.format(due);
    }
    if (cmd === "/tasks")
      return (
        (this.db.prepare("SELECT * FROM jobs ORDER BY id").all() as Job[])
          .map((j) => this.describe(j))
          .join("\n") || "No schedules."
      );
    if (
      !["/task", "/run", "/pause", "/resume-task", "/delete-task"].includes(cmd)
    )
      return;
    if (!/^\d+$/.test(arg) || rest.length) return "Expected a task ID.";
    const j = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(arg) as
      Job | undefined;
    if (!j) return "Unknown task.";
    if (cmd === "/task")
      return [
        this.describe(j),
        ...this.db
          .prepare("SELECT * FROM runs WHERE job=? ORDER BY id DESC LIMIT 5")
          .all(j.id)
          .map(
            (r) =>
              this.format(Number(r.started)) +
              " " +
              r.state +
              " " +
              truncate(String(r.result ?? ""), 300),
          ),
      ].join("\n");
    if (cmd === "/delete-task")
      this.db.prepare("DELETE FROM jobs WHERE id=?").run(j.id);
    if (cmd === "/pause")
      this.db.prepare("UPDATE jobs SET paused=1,manual=0 WHERE id=?").run(j.id);
    if (cmd === "/resume-task") {
      const r = this.db
        .prepare("UPDATE jobs SET paused=0,due=? WHERE id=? AND paused=1")
        .run(next(j.spec, this.zone, now), j.id);
      return r.changes
        ? cmd + " applied to #" + j.id
        : "#" + j.id + " is not paused.";
    }
    if (cmd === "/run") {
      const r = this.db
        .prepare(
          "UPDATE jobs SET manual=1 WHERE id=? AND manual=0 AND NOT EXISTS(SELECT 1 FROM runs WHERE job=? AND state='running')",
        )
        .run(j.id, j.id);
      return r.changes
        ? "Queued #" + j.id + " for the daemon."
        : "Already queued or running.";
    }
    return cmd + " applied to #" + j.id;
  }
  format(time: number) {
    return Temporal.Instant.fromEpochMilliseconds(time)
      .toZonedDateTimeISO(this.zone)
      .toString({ smallestUnit: "minute" });
  }
  describe(j: Job) {
    return (
      ["#" + j.id, j.spec, j.kind, j.project, j.body]
        .filter(Boolean)
        .join(" ") +
      " — " +
      (j.paused ? "paused" : this.format(j.due)) +
      (j.manual ? " (queued)" : "")
    );
  }
  tick(execute: (j: Job) => Promise<Outcome>, now = Date.now()) {
    const jobs = this.db
      .prepare("SELECT * FROM jobs WHERE manual=1 OR (paused=0 AND due<=?)")
      .all(now) as Job[];
    for (const j of jobs) {
      // Advance the deadline and claim the run before external effects.
      // The partial unique index coalesces ticks while a job is still active.
      this.db.exec("BEGIN IMMEDIATE");
      let run;
      try {
        const due =
          j.paused || j.due > now ? j.due : next(j.spec, this.zone, now, j.due);
        const changed = this.db
          .prepare(
            "UPDATE jobs SET due=?,manual=0 WHERE id=? AND due=? AND manual=? AND paused=?",
          )
          .run(due, j.id, j.due, j.manual, j.paused);
        if (changed.changes)
          run = this.db
            .prepare(
              "INSERT OR IGNORE INTO runs(job,started,state) VALUES(?,?,'running')",
            )
            .run(j.id, now);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      if (!run?.changes) continue;
      const id = run.lastInsertRowid;
      const work = Promise.resolve()
        .then(() =>
          j.kind === "remind" ? { state: "done", text: j.body } : execute(j),
        )
        .catch((e) => {
          console.error(e);
          return {
            state: j.kind === "pi" ? "uncertain" : "failed",
            text: "Check daemon logs.",
          };
        })
        .then((r) => {
          this.db
            .prepare("UPDATE runs SET state=?,result=? WHERE id=?")
            .run(r.state, r.text, id);
        })
        .catch((e) => {
          console.error("Failed to record run outcome:", e);
        })
        .finally(() => this.pending.delete(work));
      this.pending.add(work);
    }
  }
  message(now = Date.now()) {
    const r = this.db
      .prepare(
        `SELECT * FROM runs WHERE sent=0 AND state!='running' AND retry_at<=?
         ORDER BY CASE WHEN attempts=0 THEN started ELSE retry_at END, id LIMIT 1`,
      )
      .get(now);
    if (r)
      return {
        id: Number(r.id),
        attempts: Number(r.attempts),
        text:
          "#" +
          r.job +
          " " +
          r.state +
          " — " +
          truncate(String(r.result ?? ""), 3000),
      };
  }
  // Reserve before socket I/O. Even a crash leaves a bounded retry delay.
  reserve(id: number, attempts: number, now: number) {
    const delay = Math.min(3600000, 60000 * 2 ** Math.min(attempts, 6));
    return (
      this.db
        .prepare(
          `UPDATE runs SET attempts=attempts+1, retry_at=?, notification='unconfirmed'
       WHERE id=? AND attempts=? AND sent=0 AND retry_at<=?`,
        )
        .run(now + delay, id, attempts, now).changes === 1
    );
  }
  settle(
    id: number,
    attempt: number,
    status: "accepted" | "rejected" | "send_error",
  ) {
    this.db
      .prepare(
        "UPDATE runs SET sent=?, notification=? WHERE id=? AND attempts=? AND sent=0",
      )
      .run(Number(status === "accepted"), status, id, attempt);
  }
}
