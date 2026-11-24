---

name: control-pupa
description: Navigate and debug the running Pupa app one command at a time. Click, type, send, sign in as different people, read the console, the network and the server log, profile. Use to explore the app, reproduce a bug, or find why something on the page is wrong.
---

# Control Pupa

`scripts/pupa-ctl.ts` drives one long-lived **session**: a Pupa app and a Chrome page on it. Each command acts on that page and returns in well under a second, so you can look, act, and look again.

Run it from the repo root. `pupa-ctl` below stands for `scripts/pupa-ctl.ts`. `pupa-ctl help` lists every command with its arguments.

This skill is for finding out. To prove a change with evidence that someone can rerun, use the `verify-pupa` skill.

## The session

The first command starts the session, and later commands reuse it. A session keeps the target it started with, so a later command without `--live` or `--url` still acts on that target. Read `pupa-ctl info` before you `send` in a session you did not start.

- **Default.** A managed dev server on free ports, with Vite, unminified React, and a scripted agent that spends no credits. The page starts signed in as the administrator `Operator`, `operator@example.com`, which the session creates. Its data lives in `.verify/ctl/<session>/data`. An edit under `src/` reaches the session by itself: the server restarts and the page hot-reloads.
- **`--live`.** The managed server runs real Claude Code. Each `send` to an agent spends the operator's credits, so add agents with `--model haiku`.
- **`--url <url>`.** Attach to an app that already runs. The page starts signed out, and the session creates no account. Actions there change that app's real deliveries and can start real runs.
- **`--headed`.** Show the browser window. Closing that window ends the session, and the next command starts a new one with the same data, signed in as Operator again.
- **`--session <name>`.** A second session beside the first, with a browser of its own.

`pupa-ctl info` says which of these the session is and who is signed in. Finish with `pupa-ctl cleanup`. It stops the session's processes, deletes its data, and keeps `.verify/ctl/<session>/artifacts/`.

## The loop

1. **Look.** `info` gives the page in one screen. `snapshot [selector]` gives the ARIA tree. `screenshot [--name label]` saves pixels under the session's artifacts. `components <selector>` gives the React components behind an element.
2. **Act.** `new-delivery`, `select-delivery`, `add-agent`, and `send` take the user's path through the dialogs and the composer. `open <path>` opens any route. `aria-click <role> <name>`, `click`, `type`, and `press` do anything else. Each action prints the page's state after it, starting with who is signed in, with the console errors and failed requests that arrived before the page went still. One that arrives later is in `console --errors` or `network-log --failed`.
3. **Read what was recorded.** `console --errors`, `network-log --failed`, and `network-summary` read the latest 5,000 console messages and requests of the session. `server-log` prints the last 200 lines of the managed server and Vite. `watch --for <seconds>` follows all three live.
4. **Measure.** Put the action between `profile start` and `profile stop` to see which functions used the CPU. Use `record start` and `record stop` for a Playwright trace, and `trace start` and `trace stop` for a Chrome performance trace. `perf-metrics` prints totals. `wait-settle [--runs]` returns when the page is quiet.

You are done looking when you can name the element, the request, or the log line that shows the fault.

## Several people

One session is one person. To act as a second person at the same time, attach a second session to the first one's app:

```sh
pupa-ctl invite ben@example.com                 # in a room Operator owns; prints the link
pupa-ctl --session ben --url <app> join <link>  # <app> is the app line of `pupa-ctl info`
pupa-ctl --session ben send @claude 看一下
```

`join` creates the account on the invite page, or signs in when the email has one, and joins the delivery. `sign-out` and `sign-in <email>` switch who a session is. Accounts that pupa-ctl creates or signs in to use the password `pupa-ctl-password` unless you pass `--password`. `add-agent --on server` or `--on <machine name>` chooses where the agent runs. Only a delivery's owner can choose `server`, and a machine appears only to the person who added it in `我的机器`.

## Things that bite

- After `new-delivery`, `add-agent`, `send`, `sign-in`, or `join`, a `dialog:` or `alert:` part in the state line means the action did not finish. The command also exits 1.
- `send --wait` waits for the runs that this message started, not for older ones. A scripted run takes about 4 seconds. Give a live run `--timeout 300`.
- `select-delivery <title>` needs a title that names one delivery. When several match, it lists their ids and you pass one.
- `wait-settle` means no pending request and 300 ms with no DOM change. Its `--timeout` is at least 500.
- `emulate offline` fails new requests. It leaves the open event stream alone, so the reconnect banner stays hidden.
- Five failed sign-ins for one email lock that email out for 10 minutes.
- An attached session follows the app's URL. After `cleanup` or a restart of the first session, its app has a new port, so attach again.
- A session keeps running the `pupa-ctl` code it started with. After an edit under `scripts/pupa-ctl/`, run `cleanup`.
- `doctor` checks a session without starting one. Run it when a command hangs or fails in a way you cannot explain.
- In an attached session, `components` shows minified names when the app is a built client, and `server-log` has nothing to read.
