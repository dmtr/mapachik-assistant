// Docker has no network. Multiplex the loopback completions endpoint and Pi
// RPC on stdin/stdout: Pi uses JSON lines, model frames begin with a tab.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

// Resolve Pi the same way src/launch.ts does instead of hardcoding its layout.
const cli = fileURLToPath(
  new URL(
    "cli.js",
    import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"),
  ),
);

const model = process.argv[2];
let pending;
let sequence = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions")
    return res.writeHead(404).end();
  if (pending) return res.writeHead(429).end();
  const id = ++sequence;
  pending = { id, res };
  res.on("close", () => {
    if (pending?.id !== id) return;
    pending = undefined;
    process.stdout.write("\t" + JSON.stringify({ id, cancel: true }) + "\n");
  });
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4_000_000) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    if (!res.destroyed)
      process.stdout.write(
        "\t" +
          JSON.stringify({
            id,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }) +
          "\n",
      );
  } catch {
    res.writeHead(400).end();
  }
});
server.listen(8081, "127.0.0.1");
await once(server, "listening");
const dir = process.env.PI_CODING_AGENT_DIR;
mkdirSync(dir, { recursive: true });
writeFileSync(
  dir + "/models.json",
  JSON.stringify({
    providers: {
      llama: {
        baseUrl: "http://127.0.0.1:8081/v1",
        api: "openai-completions",
        apiKey: model,
        compat: { supportsDeveloperRole: false, supportsStore: false },
        models: [
          {
            id: model,
            name: model,
            reasoning: false,
            input: ["text"],
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      },
    },
  }),
);
const pi = spawn(
  process.execPath,
  [cli, ...process.argv.slice(3), "--model", "llama/" + model],
  { stdio: ["pipe", "pipe", "inherit"] },
);
pi.on("exit", (code) => process.exit(code ?? 1));
const rpc = createInterface({ input: pi.stdout });
rpc.on("line", (line) => {
  if (!process.stdout.write(line.trimStart() + "\n")) rpc.pause();
});
process.stdout.on("drain", () => rpc.resume());
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  if (!line.startsWith("\t")) return pi.stdin.write(line + "\n");
  const { id, status, data, error } = JSON.parse(line);
  if (pending?.id !== id) return;
  const { res } = pending;
  if (error) {
    pending = undefined;
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end("Local model unavailable");
    return;
  }
  if (status) res.writeHead(status, { "content-type": "text/event-stream" });
  else if (data) res.write(Buffer.from(data, "base64"));
  else {
    pending = undefined;
    res.end();
  }
});
