# Mapachik architecture

Mapachik is a single Node.js 24 process (`src/main.ts`) that gives one owner a
personal assistant in the terminal and in SimpleX Chat, backed by local storage
and isolated Pi coding workers. This document describes the system as
implemented; every name below maps to code in `src/`.

| Concern                                    | Module                                                                    | Backing store                            |
| ------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------- |
| Composition root, command routing          | `src/main.ts`                                                             | `instance.sqlite` (single-instance lock) |
| Conversation with the model                | `src/agent.ts`                                                            | `durable.sqlite` (Pi Durable)            |
| Periodic tasks and the notification outbox | `src/schedule.ts`                                                         | `schedules.sqlite` (`jobs`, `runs`)      |
| Durable 15-second timer                    | `src/clock.ts`                                                            | `clock.sqlite` (Pi Durable task)         |
| SimpleX Chat adapter                       | `src/simplex.ts`                                                          | none                                     |
| Pi worker lifecycle                        | `src/workers.ts`                                                          | `workers/<project>/session.jsonl`        |
| Worker launchers                           | `src/launch.ts` (Linux), `src/launch-docker.ts` + `src/docker.ts` (macOS) | none                                     |
| In-container multiplexer                   | `docker/worker.mjs`, `docker/Dockerfile`                                  | none                                     |

## 1. System context

```mermaid
flowchart LR
  subgraph owner["Owner"]
    term["Local terminal<br/>(readline on stdin)"]
    phone["Phone<br/>(SimpleX Chat app)"]
  end

  subgraph host["Host: one mapachik process per home"]
    main["mapachik daemon<br/>src/main.ts<br/>mode: chat or serve"]
    store[("~/.mapachik<br/>config.json + 4 SQLite files<br/>MAPACHIK_HOME overrides")]
  end

  subgraph external["External processes on the host"]
    sx["SimpleX Chat CLI<br/>WebSocket on 127.0.0.1:5225"]
    llama["llama.cpp server<br/>127.0.0.1:8080/v1"]
    oa["OpenAI API<br/>(optional, needs OPENAI_API_KEY)"]
  end

  subgraph workers["Pi coding workers: one per configured project"]
    lin["Linux: Bubblewrap sandbox<br/>src/launch.ts"]
    mac["macOS: Docker container<br/>src/launch-docker.ts"]
  end

  proj[("Trusted project checkouts<br/>config.projects: name to absolute path")]

  term -- "text lines in, replies out" --> main
  phone <--> sx
  sx -- "JSON packets" --> main
  main -- "/_send @owner" --> sx
  main -- "chat completions" --> llama
  main -- "chat completions" --> oa
  main -- "Pi RPC over stdio" --> lin
  main -- "Pi RPC over stdio + relayed completions" --> mac
  lin --> proj
  mac --> proj
  main --- store
```

- `llama:<alias>` models go only to the local llama.cpp endpoint and need no
  cloud key. Any other `model` goes through the OpenAI provider.
- Local chat and the authorized SimpleX contact share **one** conversation
  (`durable.sqlite`). Scheduled prompts use a throwaway in-memory conversation.
- Workers never share the assistant's conversation. Each has its own Pi session
  file under `~/.mapachik/workers/<project>/`.

## 2. Runtime composition

`main.ts` reads `config.json`, takes an exclusive lock so only one instance
runs per home, and then builds the components below. `chat` and `serve`
construct the same core components; only `serve` adds the clock and the SimpleX
adapter.

```mermaid
flowchart TB
  cfg["config.json<br/>model · instructions · projects · timeZone · user · owner"]
  lock[("instance.sqlite<br/>BEGIN EXCLUSIVE = single instance per home")]

  subgraph modes["main.ts modes"]
    chat["chat<br/>readline loop, /quit exits"]
    serve["serve<br/>recover() → clock → tick() → serve()"]
  end

  subgraph comps["Components built for both modes"]
    sched["Schedule<br/>src/schedule.ts"]
    workers["Workers<br/>src/workers.ts"]
    agent["openAgent()<br/>src/agent.ts"]
  end

  scheddb[("schedules.sqlite<br/>tables: jobs, runs")]
  durable[("durable.sqlite<br/>root conversation, shared by terminal and SimpleX")]
  whome[("workers/<project>/<br/>session.jsonl")]
  clk["clock()<br/>src/clock.ts"]
  clockdb[("clock.sqlite<br/>Pi Durable task mapachik.clock")]
  sx["serve()<br/>src/simplex.ts"]

  cfg --> chat
  cfg --> serve
  lock --- chat
  lock --- serve
  chat --> sched
  chat --> workers
  chat --> agent
  serve --> sched
  serve --> workers
  serve --> agent
  sched --- scheddb
  agent --- durable
  workers --- whome
  serve --> clk
  clk --- clockdb
  serve --> sx
```

Shutdown runs a fixed cleanup order: clock, workers, pending schedule runs,
agent, schedules DB, lock.

## 3. Module map

```mermaid
flowchart LR
  main["main.ts"]
  agent["agent.ts<br/>isLocal · openAgent · runPrompt"]
  clock["clock.ts"]
  schedule["schedule.ts<br/>next · Schedule"]
  simplex["simplex.ts<br/>incoming · delivery · serve"]
  workers["workers.ts<br/>validateWorkerPaths · Workers"]
  launch["launch.ts"]
  launchdocker["launch-docker.ts"]
  docker["docker.ts<br/>containerArgs · completion · relayWorker · launchDocker"]

  main --> agent
  main --> clock
  main --> schedule
  main --> simplex
  main --> workers
  simplex -. "type Schedule" .-> schedule
  workers -. "type Outcome" .-> schedule
  workers -. "RpcClient cliPath, spawned per worker" .-> launch
  workers -. "RpcClient cliPath, spawned per worker" .-> launchdocker
  launchdocker --> docker

  subgraph deps["Runtime dependencies"]
    chord["@earendil-works/chord<br/>background context"]
    piai["@earendil-works/pi-ai<br/>models and providers"]
    pidurable["@earendil-works/pi-durable<br/>Harness, storage"]
    piagent["@earendil-works/pi-coding-agent<br/>RpcClient, rpc-entry cli"]
    temporal["@js-temporal/polyfill"]
    nodesqlite["node:sqlite DatabaseSync"]
  end

  agent --> chord
  agent --> piai
  agent --> pidurable
  clock --> chord
  clock --> pidurable
  schedule --> temporal
  schedule --> nodesqlite
  workers --> piagent
  main --> nodesqlite
```

`launch.ts` and `launch-docker.ts` are not imported at run time. `Workers`
starts them with Node as the trusted Pi launcher (see section 7).

## 4. Message routing

Every line, from the terminal or from SimpleX, goes through the same
`handle()` function in `main.ts`. Scheduler commands are parsed before the model
sees anything; the model, worker output and reminder text are never parsed as
commands.

```mermaid
sequenceDiagram
  autonumber
  participant U as Owner (terminal or phone)
  participant In as readline loop or simplex.ts serve()
  participant H as main.ts handle(line)
  participant S as Schedule.command()
  participant W as Workers.command()
  participant A as Agent.chat()

  U->>In: text line
  In->>H: handle(line)
  H->>S: command(line)
  alt schedule command: /schedule /tasks /task /pause /resume-task /run /delete-task
    S-->>H: reply
    Note over H: in serve mode a /run that was queued triggers tick() at once
  else any other line starting with /
    H->>W: command(line): /sessions /start /resume /stop /ask /status
    W-->>H: reply
  else free text
    H->>A: chat(line) on the root conversation
    A-->>H: assistant text
  end
  H-->>In: reply or empty string
  In-->>U: terminal prints it, or serve() chunks it to 3000 chars and sends it
```

SimpleX input is filtered in `simplex.ts` before it reaches `handle()`: a
packet must be an unsolicited `newChatItems` event for the configured profile
(`user`), from a direct chat with the contact `owner`, carrying received text.
Everything else is ignored. Interactive replies are best effort; only
scheduled notifications use the persistent outbox in section 6.

`Agent.chat()` runs one Pi Durable turn: submit input, wait for the answer,
commit an `AssistantEntry`, and return its text. Both modes call
`harness.resume()` on startup, so pending chat work continues after a restart.

## 5. Periodic tasks: job lifecycle

`jobs` rows are the schedules. A job is `remind` (no model needed), `prompt`
(one ephemeral model turn) or `pi` (delegated to a running worker).

```mermaid
stateDiagram-v2
  direction LR
  [*] --> active: /schedule every 30m, daily 09:00 or weekly monday 09:00
  active --> paused: /pause clears a queued /run
  paused --> active: /resume-task recomputes the next due time from now
  active --> active: /run sets manual = 1
  paused --> paused: /run sets manual = 1
  active --> [*]: /delete-task
  paused --> [*]: /delete-task
```

Each execution of a job is a row in `runs`. `tick()` claims the run in one
SQLite transaction **before** any external effect, so a crash can never replay
a turn twice.

```mermaid
sequenceDiagram
  participant T as clock task every 15 s, tick() at serve start, or /run
  participant S as Schedule.tick()
  participant DB as schedules.sqlite
  participant X as execute(job) in main.ts
  participant R as runPrompt() or Workers.delegate()

  T->>S: tick(execute)
  S->>DB: SELECT jobs WHERE manual = 1 OR (paused = 0 AND due <= now)
  loop for each due job
    S->>DB: BEGIN IMMEDIATE
    S->>DB: UPDATE jobs SET due = next(spec, zone, now, old due) for a due job, manual = 0
    S->>DB: INSERT OR IGNORE INTO runs(job, started, state = running)
    S->>DB: COMMIT
    Note over S,DB: unique index one_active(job) WHERE state = running skips an occurrence that overlaps an active run
    alt kind = remind
      S->>S: outcome done with the reminder text, no model call
    else kind = prompt or pi
      S->>X: execute(job)
      X->>R: prompt: runPrompt in MemoryStorage, or pi: delegate to an idle worker
      R-->>X: Outcome(state, text)
      X-->>S: Outcome
    end
    S->>DB: UPDATE runs SET state = ?, result = ? WHERE id = ?
  end
```

Outcome of a run row:

```mermaid
stateDiagram-v2
  direction LR
  [*] --> running: claimed by tick()
  running --> done: reminder sent to outbox, prompt answered, Pi replied with text
  running --> skipped: pi job but the worker is stopped, starting or busy
  running --> failed: prompt threw, or Pi returned an empty reply
  running --> uncertain: prompt aborted, Pi delegate threw or completion unconfirmed, or daemon restarted mid-run
  done --> [*]
  skipped --> [*]
  failed --> [*]
  uncertain --> [*]
```

- Missed intervals collapse into one run because `due` is advanced from "now"
  while staying anchored to the original start time.
- `serve` runs `recover()` first: every `running` row becomes `uncertain`, and
  the outbox is pruned to the last 1,000 delivered runs.
- `pi` jobs only use a worker that is already running and idle. A stopped or
  busy worker produces a `skipped` notification; Mapachik never starts or
  resumes a worker on its own.
- Results are stored locally in plaintext, truncated to 3,000 characters when
  sent, and addressed only to the configured `owner`.

## 6. Notification outbox and delivery

Unsent results live in `runs` (`sent = 0`) with `attempts`, `retry_at` and
`notification`. In `serve` mode, `delivery()` in `simplex.ts` flushes one
message at a time every second and waits for SimpleX to confirm it.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> unsent: run finished with sent = 0 and retry_at in the past
  unsent --> unconfirmed: flush() reserves a retry, then sends with a fresh corrId
  unconfirmed --> accepted: newChatItems with the same corrId within 30 s, sent = 1
  unconfirmed --> rejected: a different response with the same corrId, slot released now
  unconfirmed --> send_error: the WebSocket send threw, slot released now
  unconfirmed --> unsent: 30 s pass with no matching response
  rejected --> unsent: eligible again when retry_at <= now
  send_error --> unsent: eligible again when retry_at <= now
  accepted --> [*]
```

- Reservation happens **before** socket I/O, so even a crash leaves a bounded
  retry delay: one minute doubling up to one hour, across reconnects and
  restarts. Retries only resend the stored text, so duplicates are possible
  when a send was accepted but the confirmation was lost.
- The daemon reconnects to `ws://127.0.0.1:5225` every three seconds while
  not shut down. Interactive model turns run on a separate queue so they never
  block delivery acknowledgements.
- Keep one private home per owner; a home with pending results must not be
  reassigned.

## 7. Pi worker isolation

`Workers` owns one `RpcClient` per project (from `@earendil-works/pi-coding-agent`).
`/start` and `/resume` spawn a launcher with Node; the launcher, not the
daemon, applies the sandbox and fails closed if it cannot. Before launching,
`validateWorkerPaths()` resolves real paths and refuses a project or state
directory that overlaps the installation, `node_modules`, the Node binary, the
system mounts or `/tmp`. The launcher is chosen by platform.

### Linux: Bubblewrap

```mermaid
flowchart LR
  subgraph daemon["mapachik daemon"]
    cmd["/start or /resume<br/>Workers.command()"]
    rpc["RpcClient<br/>cwd = project<br/>env MAPACHIK_WORKER_HOME"]
  end

  subgraph box["launch.ts: execve /usr/bin/bwrap, no fallback"]
    flags["--cap-drop ALL<br/>--unshare-pid --unshare-ipc --unshare-uts<br/>--new-session --die-with-parent<br/>tmpfs /tmp"]
    pi["Pi CLI from rpc-entry<br/>HOME = /worker<br/>--session /worker/session.jsonl"]
    ro["Read-only: /usr /bin /lib /lib64<br/>/etc/ssl /etc/pki /etc/ca-certificates<br/>Node binary and node_modules"]
  end

  proj[("Project checkout<br/>--bind, writable")]
  whome[("workers/<project><br/>--bind to /worker, writable")]
  net["Network: allowed<br/>OPENAI_API_KEY and ANTHROPIC_API_KEY passed through<br/>host Pi settings not inherited"]

  cmd --> rpc
  rpc -- "Pi RPC over stdin and stdout" --> pi
  flags -.-> pi
  pi --> proj
  pi --> whome
  pi --> ro
  pi --> net
```

Linux workers keep their own settings and model configuration inside
`workers/<project>/` and use the provider keys allowlisted above. A worker can
read and modify every file in its project checkout, including Git metadata, so
only trusted projects belong in `config.projects`.

### macOS: Docker container with relayed inference

The container has no network. `docker.ts` on the host is the only bridge to
llama.cpp, and it accepts nothing from the container except plain text
messages and function tool definitions for one pinned local model.

```mermaid
sequenceDiagram
  autonumber
  participant D as Workers (RpcClient in the daemon)
  participant L as launch-docker.ts and docker.ts relay (host)
  participant C as worker.mjs in the container
  participant P as Pi CLI in the container
  participant LL as llama.cpp on 127.0.0.1:8080

  D->>L: node src/launch-docker.ts --session /worker/session.jsonl
  L->>C: docker run --rm --init -i --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=256 --memory=2g --tmpfs /tmp --mount project --mount home to /worker mapachik-worker:local alias
  C->>C: listen on 127.0.0.1:8081 and write models.json pointing Pi at it
  C->>P: node cli.js --session /worker/session.jsonl --model llama/alias
  D->>L: Pi RPC line
  L->>C: Pi RPC line
  C->>P: forward
  P->>C: POST /v1/chat/completions on loopback 8081
  C->>L: tab-prefixed frame with id and body
  L->>L: completion(): text messages only, function tools only, model pinned, stream forced
  L->>LL: POST /v1/chat/completions with redirect error
  LL-->>L: streamed completion
  L-->>C: id frames with base64 data, then an empty end frame
  C-->>P: write chunks to the response
  P-->>C: final assistant message as an RPC line
  C-->>L: Pi RPC line
  L-->>D: forward
```

- Two channels share one pipe: Pi RPC lines pass through untouched; lines
  that start with a tab are model frames that the relay answers.
- Guards: an upstream request is aborted after 300 s without bytes from
  llama.cpp, a line over 64 MiB from the container stops it, a `cancel` frame
  aborts the upstream request, and the launcher exits only after the host
  stream has drained.
- The host-side Colima socket is `~/.colima/default/docker.sock`. The daemon
  never starts Colima and never falls back to a host-native worker.
- Workers must be started or resumed again explicitly after a daemon restart.

## 8. Durable clock

The scheduler only runs while `serve` is active. `clock.ts` installs a Pi
Durable task that sleeps for 15 seconds between ticks, so a restart resumes
the loop and an aborted task self-heals.

```mermaid
sequenceDiagram
  participant M as main.ts serve
  participant K as clock()
  participant H as Pi Durable Harness on clock.sqlite
  participant S as Schedule.tick()

  M->>K: clock(path, tick, 15000)
  K->>H: open storage and install extension scheduler with task mapachik.clock v1
  K->>H: create the task only if no live task exists, then resume()
  loop phase tick
    H->>S: tick(), errors are logged and never stop the timer
    H->>H: sleepUntil(now + 15 s, phase tick)
  end
  M->>H: close on shutdown
```

## 9. Trust boundaries

| Boundary                | Rule                                                                                                                                                  | Enforced in                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Local terminal          | Fully trusted; can manage schedules while the daemon is stopped                                                                                       | `main.ts` chat mode                  |
| SimpleX                 | Only direct messages from `owner` on the configured profile are accepted; anything else is dropped                                                    | `simplex.ts` `extractIncoming()`     |
| Model and worker output | Never parsed as commands; scheduler commands come only from the two trusted inputs                                                                    | `main.ts` `handle()`                 |
| Project checkouts       | Only configured trusted paths; workers may read and modify all files inside them                                                                      | `workers.ts` `validateWorkerPaths()` |
| Linux worker            | No write access to the installation, Node runtime or system directories; no capabilities; separate PID, IPC and UTS namespaces                        | `launch.ts`                          |
| macOS worker            | No network, read-only root filesystem, all capabilities dropped, no new privileges; the only model access is the host relay to one pinned local model | `docker.ts`, `docker/worker.mjs`     |
| State                   | `~/.mapachik` is created with `umask 077`; one process per home; results stored in plaintext                                                          | `main.ts`, `mapachik.service`        |
