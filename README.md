<img src="assets/logo.png" alt="Mapachik logo" width="160">

# Mapachik

Mapachik is an experimental personal assistant for the terminal and SimpleX Chat. Chat with a local llama.cpp model or OpenAI, schedule reminders and prompts, and optionally delegate coding tasks to Pi workers.

Pi Durable stores the conversation in SQLite. Local chat and one authorized SimpleX contact share the same history. Coding workers use separate settings and a JSONL transcript per project.

**Requirements:** Node.js 24. Chat and reminders work on macOS and Linux. Coding workers require Linux and Bubblewrap. Read [Security](SECURITY.md) before enabling remote access or workers. Diagrams of the system are in [docs/architecture.md](docs/architecture.md).

## Local setup

```sh
git clone https://github.com/dmtr/mapachik-assistant.git
cd mapachik-assistant
npm ci --ignore-scripts
umask 077
npm start -- init
npm start -- chat
```

Try `/tasks` and `/sessions` without any model credentials. Use `/quit` to exit. Run `init` only once. For the default OpenAI model, set `OPENAI_API_KEY` in your environment before starting chat.

For local chat and scheduled prompts, set `"model": "llama:qwen4-35b"` in `~/.mapachik/config.json`, replacing the alias with one from your llama.cpp server. Start the server on `127.0.0.1:8080` before Mapachik. This mode uses only the local OpenAI-compatible chat completions endpoint, without an OpenAI key or cloud fallback. The macOS Docker worker uses the same local alias; Linux workers have separate settings. Restart Mapachik after changing models.

Edit ~/.mapachik/config.json before starting. MAPACHIK_HOME overrides this directory. Set projects to a map of short names to trusted absolute paths, for example `{"backend":"/home/me/backend"}`. Keep each name bound to the same directory. Run only one instance per home. Local chat and SimpleX share the same conversation.

| Command | Action |
| --- | --- |
| /sessions | List configured projects and whether each worker is stopped, starting, running, working or unavailable |
| /start backend | Start a new Pi session |
| /ask backend Review the tests | Submit work |
| /status backend | Check progress or read the last reply |
| /stop backend | Abort work and close Pi |
| /resume backend | Reopen the saved transcript |
| /quit | Leave local chat |

Pi may defer creating a transcript until the first turn. Use /start again for an empty session. The model cannot invoke commands directly. Only configure trusted projects. See worker requirements below.

## Periodic tasks

Only the configured direct SimpleX contact on the configured profile and the trusted local chat can issue scheduling commands. They are parsed before model input. No scheduler tools are registered, and model answers, worker output and reminder text are never parsed as commands.

```text
/schedule every 30m remind Stretch
/schedule daily 09:00 prompt Suggest a short writing exercise
/schedule weekly monday 10:00 pi backend Run the tests and summarize failures
```

| Command | Behavior |
| --- | --- |
| `/tasks` | List IDs, schedules and next due times |
| `/task 1` | Show details and the last five outcomes |
| `/pause 1` | Suspend future runs and cancel a queued manual run |
| `/resume-task 1` | Restart the schedule from now |
| `/run 1` | Queue an extra run even while paused |
| `/delete-task 1` | Remove the schedule without interrupting an active run |

Use positive intervals in minutes, hours or 24-hour days (`m`, `h`, `d`). Daily and weekly times use a 24-hour clock and the optional IANA `timeZone` in config.json, defaulting to the system zone. A missing spring hour moves forward by the gap. A repeated autumn time runs once at its first occurrence.

Run one instance per home. Local chat can manage schedules while the daemon is stopped. Only `serve` executes them. The Pi Durable clock checks SQLite every 15 seconds and the daemon checks immediately at startup. Missed intervals collapse into one run. An active task skips overlapping occurrences. Reminders require no model. Each scheduled prompt uses a separate conversation without interactive history. Pi tasks require a configured project and only use an already running idle worker. A stopped or busy worker produces a skip notification. Start or resume it yourself for the next run.

The daemon records a claim before dispatch. Interrupted runs are marked uncertain on restart. Check progress before manually rerunning them. Scheduled prompts run in ephemeral memory so restarts never replay orphaned turns, and Pi requests are never automatically resubmitted. Scheduled results are stored locally in plaintext and sent to the configured owner (up to 3,000 characters). Only a matching `newChatItems` response within 30 seconds confirms SimpleX CLI acceptance. Phone delivery is unknown. A rejection releases the send slot immediately. A missing response releases it after 30 seconds. Other ready results can then proceed.

Each notification reserves its own retry before sending. Delays from attempt start double from one minute to a maximum of one hour, including across reconnects and restarts. Unconfirmed sends can produce duplicates. SQLite retains the result, attempt count (`attempts`), retry deadline (`retry_at`, Unix milliseconds for unsent rows), and last notification status (`notification`). Retries only resend the stored text. Keep a separate private home per owner. Do not reassign a home with pending results.

## Worker requirements

### macOS (Apple Silicon, Colima)

Install Homebrew Docker at `/opt/homebrew/bin/docker`, start the default Colima VM, and use a local `llama:<alias>` model. Build the image from the same checkout as the daemon and rebuild after updating dependencies or the image entrypoint:

```sh
docker -H "unix://$HOME/.colima/default/docker.sock" build -f docker/Dockerfile -t mapachik-worker:local .
TEST_DOCKER=1 npm test
```

The optional integration test runs a real local Qwen4 worker. The VM must be running to start or resume workers; the daemon does not start Colima. No host-native fallback is used. Linux Pi runs in an ephemeral, read-only container with writable temporary storage, a writable project checkout and a private persistent worker directory. Colima maps host-owned files to container root; all capabilities are dropped. Python 3, pytest, Git and ripgrep are included. The worker has no external network, Docker socket or cloud keys. Only text/tool chat completions for the selected local model are relayed over standard I/O. Bake additional dependencies into the image; host virtual environments are not Linux environments.

Only configure trusted projects. The worker can read and modify **all** files in the mounted checkout, including hidden files, Git metadata and ignored data. Review changes before running them on the host. Use a separate clean checkout if a project contains secrets. Stop and resume workers explicitly after restarting the daemon.

### Linux

Pi workers require Linux, Node.js 24, Bubblewrap at `/usr/bin/bwrap` and permitted user namespaces. Worker launch fails closed if isolation is unavailable. Use separate directories for the running installation, Node runtime, project checkout and Mapachik state. Give workers no writable access to the installation. Keep your Mapachik home private (0700).

Each project has its own writable sandbox home under `workers/<project>`. On first use, existing project JSONL files move there. The sandbox exposes the writable project, worker home and read-only system/runtime dependencies (including `/etc/ssl`, `/etc/pki` and `/etc/ca-certificates` when present), excluding scheduler files. Pi settings in the host home are no longer inherited. Workers retain network access including localhost (which includes the local SimpleX WebSocket port if reachable on loopback). Trust the projects, provider keys and local services accordingly.

## SimpleX and unattended operation

1. Create a dedicated single-profile SimpleX Chat CLI database and connect your phone as a direct contact. Use the same database prefix and relay settings on every launch.
2. Exit the interactive CLI and start its WebSocket server. For example, with an existing profile: `simplex-chat -d ~/.mapachik-simplex/chat -p 5225`. Verify it listens only on loopback.
3. In `~/.mapachik/config.json`, set `user` to the numeric local profile ID and `owner` to your numeric direct contact ID. Verify these against an incoming message from your phone. Leave `projects` empty at first.
4. Exit local chat, run `npm start -- serve`, then send `/tasks` from your phone. To test delivery, send `/schedule every 1m remind Test`, then `/delete-task ID` with the returned ID after the first notification.

The adapter expects `newChatItems` events. Interactive commands and scheduled notifications have been tested with a live SimpleX CLI on macOS. Interactive replies are best effort; scheduled notifications use a persistent delivery queue.

For Linux, adapt mapachik.service to your checkout and Node path. Ensure Node 24 is also on the service PATH for Pi. If using OpenAI, put OPENAI_API_KEY in ~/.mapachik/env with permissions 0600. Install the unit in ~/.config/systemd/user/ and run `systemctl --user daemon-reload` then `systemctl --user enable --now mapachik`. Enable user lingering if it must run after logout. Supervise SimpleX separately. Durable resumes pending chat work on startup. Reopen stopped workers manually and inspect their progress before resubmitting work.

## Checks

Run `npm run check` and `npm test`. Use `TEST_RPC=1 npm test` to include real Pi subprocesses with a temporary home and a saved session fixture. Tests require no paid model calls.

CI checks types, runs the default tests, audits dependencies and scans Git history for secrets. The optional worker test requires the Linux sandbox described above.

## License

[MIT](LICENSE)
