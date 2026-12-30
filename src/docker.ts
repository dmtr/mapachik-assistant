import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { homedir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

export const docker = "/opt/homebrew/bin/docker";
export const socket = join(homedir(), ".colima/default/docker.sock");
export const image = "mapachik-worker:local";
export const engine = ["--host", "unix://" + socket];
const LLAMA_URL = "http://127.0.0.1:8080/v1/chat/completions";
// Abort a completion after this long without any bytes from llama.cpp. Long
// generations stream indefinitely; only a stalled server is cut off.
const IDLE_MS = 300_000;
// Bound host memory for a single line from the untrusted container.
const MAX_LINE = 64 * 1024 * 1024;

export function containerArgs(
  project: string,
  home: string,
  model: string,
  rpc: string[],
) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model))
    throw Error("Invalid local model alias");
  if ([project, home].some((x) => !x.startsWith("/") || /[,"\r\n]/.test(x)))
    throw Error("Unsupported Docker mount path");
  return [
    ...engine,
    "run",
    "--rm",
    "--init",
    "-i",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=256",
    "--memory=2g",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m",
    "--log-driver=none",
    "--mount",
    `type=bind,src=${project},dst=/project`,
    "--mount",
    `type=bind,src=${home},dst=/worker`,
    image,
    model,
    ...rpc,
  ];
}

// Treat the worker as untrusted. Never proxy URLs, headers, arbitrary model
// aliases or file/media references to the host's llama.cpp router.
export function completion(body: unknown, model: string) {
  if (
    !body ||
    typeof body !== "object" ||
    !("messages" in body) ||
    !Array.isArray(body.messages) ||
    !body.messages.every(
      (m) =>
        m &&
        typeof m.role === "string" &&
        (m.content == null ||
          typeof m.content === "string" ||
          (Array.isArray(m.content) &&
            m.content.every(
              (p: unknown) =>
                p &&
                typeof p === "object" &&
                "type" in p &&
                p.type === "text" &&
                "text" in p &&
                typeof p.text === "string",
            ))),
    )
  )
    throw Error("Expected text messages");
  const { tools, tool_choice } = body as Record<string, unknown>;
  const tool = (t: unknown) =>
    t &&
    typeof t === "object" &&
    (t as { type?: unknown }).type === "function" &&
    typeof (t as { function?: { name?: unknown } }).function?.name === "string";
  if (
    (tools !== undefined && (!Array.isArray(tools) || !tools.every(tool))) ||
    (tool_choice !== undefined &&
      !(
        typeof tool_choice === "string" ||
        (tool_choice !== null &&
          typeof tool_choice === "object" &&
          !Array.isArray(tool_choice))
      ))
  )
    throw Error("Invalid tools");
  return {
    model,
    messages: body.messages,
    tools,
    tool_choice,
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 4096,
  };
}

// Split untrusted output into newline-terminated lines without unbounded
// buffering. Calls overflow once and stops reading if a line exceeds max bytes.
export function readLines(
  input: Readable,
  max: number,
  line: (text: string) => void,
  overflow: () => void,
) {
  let parts: Buffer[] = [];
  let size = 0;
  const onData = (chunk: Buffer) => {
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end !== -1;
      end = chunk.indexOf(10, start)
    ) {
      if (size + end - start > max) return fail();
      parts.push(chunk.subarray(start, end));
      const text = Buffer.concat(parts).toString();
      parts = [];
      size = 0;
      start = end + 1;
      line(text);
    }
    if (start < chunk.length) {
      size += chunk.length - start;
      if (size > max) return fail();
      parts.push(chunk.subarray(start));
    }
  };
  const fail = () => {
    input.off("data", onData);
    parts = [];
    input.resume();
    overflow();
  };
  input.on("data", onData);
}

export type RelayOptions = {
  model: string;
  url?: string;
  idleMs?: number;
  maxLine?: number;
  fetch?: typeof fetch;
};

// Pi RPC lines pass through to the host. Lines starting with a tab are model
// frames from docker/worker.mjs; relay them to the fixed llama.cpp endpoint.
export function relayWorker(
  worker: { stdout: Readable; stdin: Writable },
  host: Writable,
  options: RelayOptions,
  fatal: () => void,
) {
  const {
    model,
    url = LLAMA_URL,
    idleMs = IDLE_MS,
    maxLine = MAX_LINE,
    fetch: request = fetch,
  } = options;
  let pending: { id: number; controller: AbortController } | undefined;
  async function relay(id: number, body: unknown) {
    const controller = new AbortController();
    const idle = new AbortController();
    const signal = AbortSignal.any([controller.signal, idle.signal]);
    let timer: NodeJS.Timeout | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleMs);
    };
    pending = { id, controller };
    const frame = (fields: object) =>
      worker.stdin.write("\t" + JSON.stringify({ id, ...fields }) + "\n");
    try {
      const payload = JSON.stringify(completion(body, model));
      touch();
      const response = await request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        body: payload,
        signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error("Local inference unavailable");
      }
      frame({ status: 200 });
      for await (const chunk of response.body) {
        touch();
        if (!frame({ data: Buffer.from(chunk).toString("base64") }))
          await once(worker.stdin, "drain", { signal });
      }
    } catch {
      if (!controller.signal.aborted) frame({ error: true });
    } finally {
      clearTimeout(timer);
      if (pending?.id === id) pending = undefined;
      frame({});
    }
  }
  readLines(
    worker.stdout,
    maxLine,
    (line) => {
      if (!line.startsWith("\t")) {
        if (!host.write(line + "\n")) worker.stdout.pause();
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      const { id, body, cancel } = message as Record<string, unknown>;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
      if (cancel) {
        if (pending && pending.id === id) pending.controller.abort();
        return;
      }
      pending?.controller.abort();
      void relay(id, body);
    },
    () => {
      pending?.controller.abort();
      fatal();
    },
  );
  host.on("drain", () => worker.stdout.resume());
}

// Pipe writes are asynchronous: exiting right away can drop the last lines
// relayed to the daemon. Exit once the host stream has drained.
export function exitWhenDrained(code: number, out: Writable) {
  if (out.writableLength) out.once("drain", () => process.exit(code));
  else process.exit(code);
}

export function launchDocker(
  project: string,
  home: string,
  model: string,
  rpc: string[],
) {
  const child = spawn(docker, containerArgs(project, home, model, rpc), {
    cwd: homedir(),
    stdio: ["pipe", "pipe", "inherit"],
    env: { HOME: homedir(), PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
  });
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdin.on("end", stop);
  createInterface({ input: process.stdin }).on("line", (line) =>
    child.stdin.write(line.trimStart() + "\n"),
  );
  child.stdin.on("error", stop);
  // "close" (not "exit") waits for the container's stdio to flush.
  child.on("close", (code) => exitWhenDrained(code ?? 1, process.stdout));
  relayWorker(child, process.stdout, { model }, () => {
    console.error("Worker output line too long; stopping container.");
    stop();
  });
}
