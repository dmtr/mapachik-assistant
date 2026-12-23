// RpcClient starts this trusted launcher with Node. Never fall back to an
// unsandboxed worker if user namespaces or a required mount are unavailable.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";

const root = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));
const project = realpathSync(process.cwd());
const home = process.env.MAPACHIK_WORKER_HOME;
if (!home) throw Error("MAPACHIK_WORKER_HOME is required.");
const cli = fileURLToPath(
  new URL(
    "cli.js",
    import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"),
  ),
);
const execReal = realpathSync(process.execPath);
const args = [
  "bwrap",
  "--die-with-parent",
  "--new-session",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--cap-drop",
  "ALL",
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  "--tmpfs",
  "/tmp",
];
for (const path of [
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/ssl",
  "/etc/pki",
  "/etc/ca-certificates",
  "/etc/nsswitch.conf",
]) {
  if (existsSync(path)) args.push("--ro-bind", path, path);
}
args.push("--bind", project, project, "--bind", home, "/worker");
// Mount runtime dependencies after writable binds so they can never be shadowed.
const runtimePaths = new Set([
  process.execPath,
  execReal,
  join(root, "node_modules"),
]);
for (const path of runtimePaths) {
  if (existsSync(path)) args.push("--ro-bind", path, path);
}
args.push(
  "--chdir",
  project,
  "--setenv",
  "HOME",
  "/worker",
  "--setenv",
  "PATH",
  dirname(process.execPath) + ":/usr/bin:/bin",
);
const env: Record<string, string> = {};
for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
  if (process.env[key]) env[key] = process.env[key]!;
}
args.push("--", process.execPath, cli, ...process.argv.slice(2));
process.execve!("/usr/bin/bwrap", args, env);
