import { realpathSync } from "node:fs";
import { launchDocker } from "./docker.ts";

if (process.platform !== "darwin") throw Error("Expected macOS");
launchDocker(
  realpathSync(process.cwd()),
  realpathSync(process.env.MAPACHIK_WORKER_HOME!),
  process.env.MAPACHIK_DOCKER_MODEL!,
  process.argv.slice(2),
);
