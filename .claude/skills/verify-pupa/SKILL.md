---

name: verify-pupa
description: Prove a change to Pupa by driving the real web app in headless Chrome. Use after changing what a user sees or does in Pupa, from signing in to a delivery room, and when asked to verify or screenshot Pupa.
---

# Verify Pupa

Pupa is a Node server on `127.0.0.1` that serves a React client to people who sign in. The user works in the browser, so proof is a **journey**: a Playwright spec that performs the user's actions on a running **instance** and leaves **evidence** on disk.

Run every command from the repo root. `pupa-verify` below stands for `.claude/skills/verify-pupa/scripts/pupa-verify.ts`. It needs `pnpm install` to have run and Google Chrome to be installed.

Before you drive, read [`features/README.md`](features/README.md). It maps each user-facing feature to its entry points, its stable handles, and the end state that proves it.

## Launch

```sh
pupa-verify launch          # scripted agent
pupa-verify launch --live   # real Claude Code
```

Set `DATABASE_URL` to a Postgres URL that can run `CREATE DATABASE` (for example `postgres://pupa:pupa@127.0.0.1:5432/pupa` after `docker compose up -d`). `launch` creates a fresh database per run (before creating `.verify/<run>/`), builds the client, starts a server on a free port with an empty data directory under `.verify/<run>/`, and signs up `Operator`, `operator@example.com`, password `operator-password`, through `POST /api/signup`. That sign-up creates a team named `默认团队` with a generated id, and Operator is its `owner`. Read the id with `request.get("/api/orgs")`, then `.orgs[0].id`. The database also holds a seeded, empty `默认团队` (`org_0000000000000000`) that Operator is not in. Pupa has no platform administrator. A team `owner` or `admin` may place agents on the server, and server agents are on for every `pupa-verify` instance. `launch` saves Operator's sign-in as a Playwright storage state in `.verify/<run>/admin.json` and returns when the API answers and the built client is served. It prints the run id, the mode, the URL, Operator's email and password, the sign-in file, and the artifacts directory. The desktop shell and Tailscale mesh mode (`pnpm mesh`) are outside `pupa-verify`. The desktop shell is covered by `e2e/desktop.spec.ts`.

The server listens on `127.0.0.1` only. `launch`, `drive`, and `machine` drop every `PUPA_` variable of your shell from the processes they start, and the server gets `PUPA_HOST=127.0.0.1`, so an exported `PUPA_HOST`, `PUPA_PUBLIC_URL`, `PUPA_ORG_SIGNUP`, `PUPA_SERVER_AGENTS`, `PUPA_TAILSCALE_MODE`, or `PUPA_E2E_*` variable changes nothing.

Pick the mode by the claim you need to prove:

- **scripted** runs `e2e/serve.ts`, answers every mention with the same four steps and the same reply, and shortens the machine disconnect grace window to 4 seconds. It spends no credits. Use it for the client, the timeline, people, teams, and run states.
- **live** runs `src/server/main.ts` with real Claude Code in that agent's workspace (`<dataDir>/workspaces/<workspaceId>`), uses the 2-minute disconnect grace window, and spends the operator's credits. Use it when the change touches `src/runtime/runners/claude-code.ts` or `src/server/modules/runs/prompt.ts`, or when the claim is about what a real agent does. Choose `Haiku 5.5` in the add-agent dialog.

Both modes allow self-serve team sign-up (`orgSignup: true`), so the sign-in card shows `创建团队`.

Each launch is a separate instance with its own port and data. When several run, pass `--run <id>` to every other command.

## Doctor

```sh
pupa-verify doctor
pupa-verify doctor --json
```

Read-only. It passes when the process is the one this run started, the URL serves the API and the client, and both the source and the built client are the ones the instance was launched from. It also says whether the saved sign-in still works. `drive`, `snapshot`, `rooms`, `timeline`, and `machine` run it first, refuse a failing instance, and sign Operator in again when a journey ended that session.

A `build` failure means the source or `dist/web` changed after launch. Run `stop`, then `launch`.

## Drive

1. **Look.** `pupa-verify snapshot /` (or `/o/<org id>`, `/d/<delivery id>`, `/invite/<token>`, `/join/<token>`) waits for the route to finish loading, prints its ARIA tree as Operator sees it, and saves a screenshot. `pupa-verify rooms` lists the route of each delivery Operator belongs to. To explore step by step before you write a journey, use the `control-pupa` skill.
2. **Write the journey.** Copy a template to `.verify/journeys/<name>.spec.ts`, a directory `launch` creates, and replace its steps with the recipe from the feature file. [`journey.template.spec.ts`](journey.template.spec.ts) is Operator alone. [`together.template.spec.ts`](together.template.spec.ts) adds a second person who joins through an invite link in a browser context of their own, and an agent on that person's machine. Locate elements by role and accessible name. Call `evidence("<nn>-<state>")` before the action under test and after its result.
3. **Run it.** `pupa-verify drive .verify/journeys/<name>.spec.ts`. Every journey starts signed in as Operator, in `page` and in the `request` fixture.
4. **Read the evidence.** Open each screenshot the journey saved. The journey is done when it passes and every screenshot shows the state you claim.

A journey worth keeping moves to `e2e/` as a regression spec. The specs in `e2e/` expect the account that `e2e/first-run.setup.ts` creates, not Operator, so run them with `pnpm e2e`.

## Machines

```ts
execFileSync(
	process.execPath,
	[
		".claude/skills/verify-pupa/scripts/pupa-verify.ts",
		"machine",
		`--run=${process.env.PUPA_VERIFY_RUN}`,
	],
	{ input: `${token}\n`, encoding: "utf8" },
);
```

`machine [--dir <directory>] [--mount <name>=<directory>] [--ready <antigravity|grok>]` reads a token from the `我的机器` dialog on its standard input, starts the machine program against the instance, writes the token to the program's standard input, and returns when that program has reported which of Claude Code, Codex, Grok CLI, and Antigravity CLI are usable. No token is ever in a command line. Call it from the journey that read the token, as `together.template.spec.ts` does. A token typed into a shell command, even piped, sits in that shell's command line. Both modes run `src/machine/main.ts`. A scripted instance puts fake `claude`, `codex`, `grok`, and `agy` commands ahead on `PATH`, from `e2e/fake-programs.ts`. The shims are written outside the project, under the system temporary directory or `~/.pupa/verify-bin`, and that directory is recorded for the run. The directory is created with mode `0700`. A symlink or another user's directory is refused. Another machine in the run reuses the directory when this user still owns it. `stop` removes the recorded directory. When both of those sit inside `--dir` or any `--mount` directory, `machine` refuses and asks for a `--dir` that contains neither. By default, Claude Code and Codex report ready, while Grok CLI and Antigravity CLI report not logged in. The scripted `codex` reports the models `gpt-6.3-astra` and `gpt-7-test`, so the `添加 Agent` dialog's Codex model defaults to `GPT-6.3 Astra（默认）`. Pass `--ready antigravity` and/or `--ready grok` (scripted mode only; `--ready cursor` is kept as an alias for `grok`) to mark those shims ready without relying on shell `PUPA_*` variables. Pass repeatable `--mount <name>=<directory>` (or `<name>:<label>=<directory>`) to authorize named local host mounts on that machine. `--dir` sets the machine's workspaces root, where `Pupa 远程工作桌` (`remote-desk`) agents work inside `<dir>/<workspaceId>/`; without `--dir`, it defaults to `.verify/<run>/machines/<nn>/project`, and `machine` prints it on its `dir` line. A scripted Codex job replies with `machineReply` from `e2e/contract.ts` and writes `from-codex.md` inside that agent's workspace (`<dir>/<workspaceId>/from-codex.md` for `remote-desk`, or the mounted directory for `host-mount`). A live instance probes `claude`, `codex`, `grok`, and `agy` already on that computer's PATH and runs the same command the probe accepted. A different `claude` earlier on PATH is the Claude Code that runs. Real Claude Code runs only when that probe says `claude` is usable.

## Evidence

Everything lands in `.verify/<run>/artifacts/`:

- `<nn>-<journey>/` holds one folder per test with each `evidence()` screenshot and ARIA snapshot, a final screenshot, and `trace.zip`. For a journey in `.verify/journeys/` the folder's name starts with `.verify-journeys-`, so `ls` hides it. Use `find`.
- `<nn>-snapshot-<route>/` holds `page.png` and `page.aria.yml`.
- `timelines/<delivery id>.jsonl` holds a delivery's stored events. `timeline` writes the events so far, and `stop` replaces the file with the final ones.

Each machine keeps its log in `.verify/<run>/machines/<nn>/machine.log`.

Proof standards for Pupa:

- Perform the behavior under test through the browser. An HTTP call may set up a precondition, such as a delivery that already has an agent.
- Prove stored state with `pupa-verify timeline <delivery id>`, run after the run card has left `running`. The timeline is what the server stored. The page is a fold of it, so a correct page with a wrong timeline is a bug.
- In live mode, assert the files the agent wrote inside the journey. Each agent has its own workspace recorded on its `member.joined` event (`member.agent.workspace.id` in `.verify/<run>/artifacts/timelines/<delivery id>.jsonl`): `<dataDir>/workspaces/<workspaceId>` for a server agent, `<dir>/<workspaceId>` for a machine `remote-desk` agent, or the mounted directory passed to `--mount` for a `host-mount` agent.
- State the mode beside each claim. Scripted evidence proves the client and the run lifecycle. Only live evidence proves that Claude Code did the work.

## Cleanup

```sh
pupa-verify stop
pupa-verify stop --dry-run
```

`stop` stops every machine this run started, then the server, reads every delivery's timeline from its database into the artifacts, and deletes the data directory and `admin.json`. `stop --dry-run` prints one JSON object that names those steps and deletes nothing. When `--run` does not name one instance, that object has `ok: false` and names the refusal. `wouldDropDatabase` is true only when the instance has a database and `DATABASE_URL` is still a postgres URL. `doctor --json` and `rooms --json` print one JSON object. When the instance fails the doctor, `--run` does not name one running instance, the instance record is unreadable, sign-in cannot be restored, the delivery list cannot be read, or that list is not the expected JSON, `rooms --json` and `doctor --json` print one check object and the refusal stays on standard error. The other commands print prose. `launch` has no `--dry-run`. It identifies the server by the recorded pid and by the run id on its command line, and each machine by a process title that carries the run id. A run still in flight ends as `cancelled`, because the server cancels it on shutdown. Run `stop` after a failed journey too.

The artifacts, the machine directories, `instance.json`, and `server.log` stay in `.verify/<run>/`. `.verify/` is ignored by git. A journey's screenshots, ARIA snapshots, and `trace.zip` can show the instance's invite links, machine tokens, temporary passwords, and session cookies. None of them works after `stop`, because the database that would accept them is gone.

## Helpers

`pupa-verify` with no arguments prints its commands. `playwright.config.ts` in this folder is the config `drive` uses: it reads the instance URL and the saved sign-in from the environment, sends the current `x-pupa-contract` header on API requests and new contexts, records a trace, and takes a screenshot at the end of every journey.
