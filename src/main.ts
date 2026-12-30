#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isLocal, openAgent, runPrompt } from "./agent.ts";
import { Schedule } from "./schedule.ts";
import { clock } from "./clock.ts";
import { DatabaseSync } from "node:sqlite";
import { Workers } from "./workers.ts";
import { serve } from "./simplex.ts";

type Config = {
  model: string;
  instructions: string;
  projects: Record<string, string>;
  timeZone?: string;
  user: number;
  owner: number;
};

function parseConfig(raw: unknown, mode: "chat" | "serve"): Config {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw Error("Invalid config.json: expected a JSON object.");
  const obj = raw as Record<string, unknown>;
  if (typeof obj.model !== "string" || !obj.model.trim())
    throw Error("Invalid config.json: model must be a non-empty string.");
  if (typeof obj.instructions !== "string")
    throw Error("Invalid config.json: instructions must be a string.");
  if (
    !obj.projects ||
    typeof obj.projects !== "object" ||
    Array.isArray(obj.projects) ||
    !Object.values(obj.projects).every(
      (v) => typeof v === "string" && v.trim().length > 0,
    )
  )
    throw Error(
      "Invalid config.json: projects must map names to non-empty paths.",
    );
  if (
    obj.timeZone !== undefined &&
    (typeof obj.timeZone !== "string" || !obj.timeZone.trim())
  )
    throw Error("Invalid config.json: timeZone must be a non-empty string.");
  const user = Number(obj.user ?? 0);
  const owner = Number(obj.owner ?? 0);
  if (
    mode === "serve" &&
    ![user, owner].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw Error("Configure user and owner IDs before starting the daemon.");
  return {
    model: obj.model,
    instructions: obj.instructions,
    projects: obj.projects as Record<string, string>,
    timeZone: obj.timeZone,
    user,
    owner,
  };
}

process.umask(0o077);
const home = resolve(process.env.MAPACHIK_HOME || join(homedir(), ".mapachik"));
const path = join(home, "config.json");
const mode = process.argv[2];
if (mode === "init") {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      {
        model: "gpt-4.1-mini",
        instructions:
          "You are Mapachik. Session controls are available to the owner via slash commands only.",
        projects: {},
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        user: 0,
        owner: 0,
      },
      null,
      2,
    ),
    { flag: "wx" },
  );
  console.log(path);
} else if (mode === "chat" || mode === "serve") {
  const config = parseConfig(JSON.parse(readFileSync(path, "utf8")), mode);
  const controller = new AbortController();
  const stop = () => controller.abort();
  let lock: DatabaseSync | undefined;
  let schedules: Schedule | undefined;
  let workers: Workers | undefined;
  let agent: Awaited<ReturnType<typeof openAgent>> | undefined;
  let closeClock: (() => Promise<void>) | undefined;
  try {
    lock = new DatabaseSync(join(home, "instance.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    schedules = new Schedule(
      join(home, "schedules.sqlite"),
      config.projects,
      config.timeZone,
    );
    workers = new Workers(home, config.projects, config.model);
    agent = await openAgent(
      join(home, "durable.sqlite"),
      config.model,
      config.instructions,
    );
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const activeSchedules = schedules;
    const activeWorkers = workers;
    const activeAgent = agent;
    // Scheduled prompts run in ephemeral memory storage so restarts never replay orphaned turns.
    const tick = () =>
      activeSchedules.tick(async (j) => {
        if (j.kind === "pi")
          return activeWorkers.delegate(j.project, j.body, controller.signal);
        if (!isLocal(config.model) && !process.env.OPENAI_API_KEY)
          return { state: "failed", text: "Set OPENAI_API_KEY for prompts." };
        try {
          return {
            state: "done",
            text: await runPrompt(
              config.model,
              config.instructions,
              j.body,
              controller.signal,
            ),
          };
        } catch (error) {
          if (controller.signal.aborted)
            return {
              state: "uncertain",
              text: "Interrupted. Check progress before running again.",
            };
          throw error;
        }
      });
    async function handle(input: string) {
      const line = input.trim();
      if (!line) return "";
      try {
        const reply = activeSchedules.command(line);
        if (reply !== undefined) {
          if (
            mode === "serve" &&
            /^\/run(?:\s|$)/.test(line) &&
            reply.startsWith("Queued #")
          )
            tick();
          return reply;
        }
        if (line.startsWith("/")) return await activeWorkers.command(line);
        if (!isLocal(config.model) && !process.env.OPENAI_API_KEY)
          return "Set OPENAI_API_KEY to enable chat.";
        return await activeAgent.chat(line, false, controller.signal);
      } catch (error) {
        console.error(error);
        return "Request failed. Check daemon logs.";
      }
    }
    if (mode === "serve") {
      activeSchedules.recover();
      closeClock = await clock(join(home, "clock.sqlite"), tick);
      tick();
      await serve(
        config.user,
        config.owner,
        handle,
        controller.signal,
        activeSchedules,
      );
    } else {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        signal: controller.signal,
      });
      for await (const line of rl) {
        if (line.trim() === "/quit") {
          rl.close();
          break;
        }
        const reply = await handle(line);
        if (reply) console.log(reply);
      }
    }
  } finally {
    stop();
    const cleanup: Array<() => unknown> = [
      () => closeClock?.(),
      () => workers?.close(),
      () => schedules && Promise.allSettled(schedules.pending),
      () => agent?.close(),
      () => schedules?.db.close(),
      () => lock?.close(),
    ];
    for (const step of cleanup) {
      try {
        await step();
      } catch (error) {
        console.error(error);
      }
    }
  }
} else console.log("Usage: mapachik init | chat | serve");
