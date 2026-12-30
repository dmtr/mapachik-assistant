import { RpcClient } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import {
  realpathSync,
  mkdirSync,
  renameSync,
  lstatSync,
  type Stats,
} from "node:fs";

import { docker, socket } from "./docker.ts";
import { existsSync } from "node:fs";
import type { Outcome } from "./schedule.ts";

const WORKER_COMMANDS = new Set([
  "/start",
  "/resume",
  "/stop",
  "/ask",
  "/status",
]);
const SYSTEM_MOUNT = /^\/(usr|lib64?|bin|etc|proc|dev|worker)(\/|$)/;

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isProcessDeadError(error: unknown) {
  return (
    error instanceof Error &&
    /^(Agent process|Client not started)/.test(error.message)
  );
}

export function validateWorkerPaths(
  projectPath: string,
  statePath: string,
  codePath = fileURLToPath(new URL("../", import.meta.url)),
  execPath = process.execPath,
) {
  const project = realpathSync(projectPath);
  const stateDir = realpathSync(statePath);
  const code = realpathSync(codePath);
  const nodeBin = realpathSync(execPath);
  const nodeModules = join(code, "node_modules");
  if (
    overlaps(code, project) ||
    overlaps(nodeBin, project) ||
    stateDir === nodeModules ||
    stateDir.startsWith(nodeModules + "/")
  )
    throw Error(
      "Keep projects and scheduler storage separate from the running installation and Node runtime.",
    );
  if (
    project === "/" ||
    project === "/tmp" ||
    resolve(projectPath) === "/tmp" ||
    overlaps(project, stateDir) ||
    SYSTEM_MOUNT.test(project) ||
    stateDir === "/" ||
    SYSTEM_MOUNT.test(stateDir)
  )
    throw Error("Use a project outside Mapachik storage and system mounts.");
  return { project, stateDir };
}

export class Workers {
  active = new Map<string, RpcClient>();
  dir: string;
  projects: Record<string, string>;
  cancellations = new Map<string, () => void>();
  reserved = new Set<string>();
  stateTimeoutMs = 3000;
  model: string;
  constructor(dir: string, projects: Record<string, string>, model = "") {
    this.model = model;
    this.dir = dir;
    this.projects = projects;
  }
  private async evict(id: string, worker: RpcClient) {
    if (this.active.get(id) === worker) this.active.delete(id);
    this.cancellations.get(id)?.();
    await worker.stop().catch(() => {});
  }
  // One project's /sessions state. A wedged worker must not stall the whole
  // listing for RpcClient's 30 s request timeout.
  private async session(id: string) {
    const worker = this.active.get(id);
    if (!worker) return this.reserved.has(id) ? "starting" : "stopped";
    let timer: NodeJS.Timeout | undefined;
    try {
      const state = await Promise.race([
        worker.getState(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error("State timeout")),
            this.stateTimeoutMs,
          );
        }),
      ]);
      return state.isStreaming ||
        state.isCompacting ||
        state.pendingMessageCount
        ? "working"
        : "running";
    } catch (error) {
      if (!isProcessDeadError(error)) return "unavailable";
      await this.evict(id, worker);
      return "stopped";
    } finally {
      clearTimeout(timer);
    }
  }
  async delegate(
    id: string,
    text: string,
    signal: AbortSignal,
    healthCheckMs = 5000,
  ): Promise<Outcome> {
    const worker = this.active.get(id);
    const skip = (reason: string): Outcome => ({
      state: "skipped",
      text: id + " " + reason,
    });
    if (!worker) return skip("is stopped.");
    if (this.reserved.has(id)) return skip("is busy.");
    this.reserved.add(id);
    let answer = "";
    let off = () => {};
    let timer: NodeJS.Timeout | undefined;
    let health: NodeJS.Timeout | undefined;
    let cancel = () => {};
    try {
      let state;
      try {
        state = await worker.getState();
      } catch (error) {
        if (isProcessDeadError(error)) {
          await this.evict(id, worker);
          return skip("is stopped.");
        }
        throw error;
      }
      if (state.isStreaming || state.isCompacting || state.pendingMessageCount)
        return skip("is busy.");
      if (signal.aborted || worker !== this.active.get(id))
        return skip("is unavailable.");
      const finished = new Promise<boolean>((resolve) => {
        off = worker.onEvent((event) => {
          if (
            event.type === "message_end" &&
            event.message.role === "assistant"
          ) {
            const m = event.message;
            answer =
              m.stopReason === "error" || m.stopReason === "aborted"
                ? ""
                : m.content
                    .map((c) => (c.type === "text" ? c.text : ""))
                    .join("");
          }
          if (event.type === "agent_settled") resolve(true);
        });
        cancel = () => resolve(false);
        this.cancellations.set(id, cancel);
        signal.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(cancel, 3600000);
        if (healthCheckMs > 0) {
          health = setInterval(() => {
            worker.getState().catch((error) => {
              if (isProcessDeadError(error)) {
                void this.evict(id, worker);
                cancel();
              }
            });
          }, healthCheckMs);
          health.unref();
        }
      });
      const disposition = await worker.prompt(text);
      if (disposition !== "started" || !(await finished))
        return {
          state: "uncertain",
          text: id + " completion unconfirmed. Check /status " + id,
        };

      return {
        state: answer ? "done" : "failed",
        text: id + " — " + (answer || "No reply."),
      };
    } finally {
      this.cancellations.delete(id);
      off();
      clearTimeout(timer);
      clearInterval(health);
      signal.removeEventListener("abort", cancel);
      this.reserved.delete(id);
    }
  }
  async command(line: string) {
    const [cmd, id] = line.split(/\s+/);
    if (cmd === "/sessions") {
      const keys = Object.keys(this.projects);
      const rows = await Promise.all(
        keys.map(async (key) => key + " " + (await this.session(key))),
      );
      return rows.join("\n") || "No projects configured.";
    }
    if (!WORKER_COMMANDS.has(cmd)) return "Unknown command.";
    if (!/^[a-zA-Z0-9_-]+$/.test(id || "") || !Object.hasOwn(this.projects, id))
      return "Unknown project.";
    if (this.reserved.has(id) && cmd !== "/status" && cmd !== "/stop")
      return "Project is busy.";
    const home = join(this.dir, "workers", id);
    const file = "/worker/session.jsonl";
    const local = join(home, "session.jsonl");
    const worker = this.active.get(id);
    if (cmd === "/start" || cmd === "/resume") {
      if (worker) return "Already running.";
      this.reserved.add(id);
      try {
        const { project, stateDir } = validateWorkerPaths(
          this.projects[id],
          this.dir,
        );
        mkdirSync(home, { recursive: true, mode: 0o700 });
        if (realpathSync(home) !== join(stateDir, "workers", id))
          throw Error("Unsafe worker directory");
        const legacy = join(this.dir, id + ".jsonl");
        const legacyStat = lstatOrNull(legacy);
        let localStat = lstatOrNull(local);
        if (legacyStat && !localStat) {
          if (!legacyStat.isFile()) throw Error("Invalid session");
          renameSync(legacy, local);
          localStat = lstatOrNull(local);
        }
        if (localStat && !localStat.isFile()) throw Error("Invalid session");
        if ((localStat !== null) !== (cmd === "/resume"))
          return localStat !== null ? "Use /resume." : "Use /start.";
        const mac = process.platform === "darwin";
        if (mac && !/^llama:[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(this.model))
          return "macOS workers require a local llama:<alias> model.";
        if (mac && (!existsSync(docker) || !existsSync(socket)))
          return "Docker unavailable. Check Homebrew Docker and start Colima.";
        const client = new RpcClient({
          cwd: project,
          env: {
            MAPACHIK_WORKER_HOME: home,
            MAPACHIK_DOCKER_MODEL: this.model.slice(6),
          },
          cliPath: fileURLToPath(
            new URL(
              mac ? "./launch-docker.ts" : "./launch.ts",
              import.meta.url,
            ),
          ),
          args: ["--session", file],
        });
        try {
          await client.start();
          const state = await client.getState();
          if (state.sessionFile !== file) throw Error("Unexpected Pi session");
          this.active.set(id, client);
          return "Running " + id;
        } catch (error) {
          await client.stop().catch(() => {});
          if (mac) {
            console.error(error);
            return (
              "Cannot start " +
              id +
              ". Check Colima, the mapachik-worker:local image and assistant logs."
            );
          }
          throw error;
        }
      } finally {
        this.reserved.delete(id);
      }
    }
    if (!worker) return "Project is stopped.";
    if (cmd === "/stop") {
      this.active.delete(id);
      this.cancellations.get(id)?.();
      try {
        await worker.abort().catch(() => {});
      } finally {
        await worker.stop().catch(() => {});
      }
      return "Stopped " + id;
    }
    if (cmd === "/ask") {
      const match = /^\/ask\s+\S+\s+([\s\S]+)$/.exec(line);
      if (!match || !match[1].trim()) return "Usage: /ask <project> <prompt>";
      this.reserved.add(id);
      try {
        const disposition = await worker.prompt(match[1]);
        if (disposition === "queued") return "Queued. Use /status " + id;
        if (disposition === "handled") return "Handled. Use /status " + id;
        return "Submitted. Use /status " + id;
      } catch (error) {
        if (isProcessDeadError(error)) {
          await this.evict(id, worker);
          return "Project is stopped.";
        }
        throw error;
      } finally {
        this.reserved.delete(id);
      }
    }
    if (cmd === "/status") {
      try {
        const state = await worker.getState();
        return state.isStreaming ||
          state.isCompacting ||
          state.pendingMessageCount
          ? "Working"
          : (await worker.getLastAssistantText()) || "Idle";
      } catch (error) {
        if (isProcessDeadError(error)) {
          await this.evict(id, worker);
          return "Project is stopped.";
        }
        throw error;
      }
    }
    return "Unknown command.";
  }
  async close() {
    for (const cancel of this.cancellations.values()) cancel();
    this.cancellations.clear();
    await Promise.allSettled([...this.active.values()].map((w) => w.stop()));
    this.active.clear();
  }
}
