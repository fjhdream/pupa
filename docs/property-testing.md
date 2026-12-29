# Property-Based Testing & Historical Bug Ledger

Pupa distills historical defect classes into executable, shrinking property-based tests (PBTs) powered by `fast-check` and `node:test`, complementing TLA+/TLC formal verification, policy mutation testing, golden contract fixtures, and Playwright E2E specs.

## Running property tests

```sh
# Deterministic PR-mode run (fixed per-property seeds via packages/contract/src/pbt.ts)
pnpm test:pbt

# Deep random fuzz run (random seed, 8x run count multiplier)
pnpm test:pbt:deep

# Replay an exact failing seed and shrinking path printed by fast-check
PUPA_PBT_SEED=<seed> PUPA_PBT_PATH="<path>" node scripts/with-test-postgres.ts -- --test <file.pbt.test.ts>
```

All `*.pbt.test.ts` files also run automatically as part of `pnpm test`, `pnpm check`, `pnpm check:contract`, `pnpm check:web`, and `pnpm check:server`. Scheduled high-iteration fuzzing runs nightly via `.github/workflows/pbt-nightly.yml` (and supports manual `workflow_dispatch` seed replay).

### Determinism and anti-flake conventions

1. Every `fc.assert` uses `pbtOptions(label, { runs, examples })` from `packages/contract/src/pbt.ts`.
   - When `PUPA_PBT_SEED` is unset, `pbtOptions` derives a stable 32-bit seed from `defaultPbtSeed ^ fnv1a(label)`.
   - When `PUPA_PBT_SEED=<integer>`, that exact seed is passed to `fast-check` for one-command failure replay.
   - When `PUPA_PBT_SEED=random`, fresh seeds are explored on each run.
   - `PUPA_PBT_SCALE` scales every test's base `runs` proportionally (so pure tests and database stateful tests scale safely together); `PUPA_PBT_RUNS` overrides `numRuns` explicitly.
2. Known historical bug repros are pinned in `examples: [...]` so every historical regression runs on every PR regardless of seed.
3. Stateful async suites freeze background `setInterval` sweepers and drive fake clocks explicitly so real wall-clock timers never race with model steps.

### Find mistakes that no test notices

`scripts/mutation.ts` makes one small wrong change at a time in the contract and runs modules, and tells you which changes no test notices. Run it without arguments to see every option.

Run it in a separate worktree. Stryker rewrites the source file on disk while it runs, so an edit you make there is lost. A run of the files in `src/server/modules/runs/` takes hours. Use `--sample` for those.

```sh
W="node scripts/with-test-postgres.ts -- scripts/mutation.ts"

# Record which test runs which code. Repeat it after you add tests.
$W cover

# Stryker's mutants, then the script's own mutants of the SQL.
$W run packages/contract/src/mentions.ts
$W run src/server/modules/runs/store.ts --sql

# List what survived.
node scripts/mutation.ts report packages/contract/src/mentions.ts

# Check that a test you just wrote catches mutants 3 and 14.
$W try packages/contract/src/mentions.ts --ids 3,14 --only packages/contract/src/mentions.test.ts
```

Read each survivor before you write a test. It can be a missing assertion, code that nothing uses, or a change that no input can show. Half of Stryker's mutants are sealed, and `report` shows them only with `--unseal`. Look at them after your tests are done. They show whether your tests catch more than the mutants you read.

## Historical bug classes -> PBT suite map

| Domain                                                                                                                      | Historical commits covered                                       | PBT suite                                                           | Verification style                                         |
| :-------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- | :------------------------------------------------------------------ | :--------------------------------------------------------- |
| Mention code-blanking & offset invariants                                                                                   | `b0b18ee`                                                        | `packages/contract/src/mentions.pbt.test.ts`                        | Pure PBT (CommonMark §4.5 fences + §6.1 inline delimiters) |
| Markdown image downgrade, `@`-menu state machine, typed line breaks, run card summary & grouping                            | `b0b18ee`, `db177ac`, `fadc81f`, `2404d28`                       | `web/src/features/rooms/markdown-mentions.pbt.test.ts`              | Pure & React SSR PBT                                       |
| Sandbox confinement, env allowlists, bypass symlink protection, workspace scrubber                                          | `6d023b8`, `ef72b4d`, `ea0f1ee`, `e1cd5c4`                       | `src/runtime/runners/confine.pbt.test.ts`                           | Pure + randomized temp-tree PBT                            |
| PATH / relative PATH lookup, `.grok/bin/grok` lookup, Windows `.cmd` shim inspection, hook interpreter selection            | `8d1db65`, `ea0f1ee`, `923c14c`, `5c9800b`                       | `src/runtime/runners/command.pbt.test.ts`                           | Randomized filesystem & PATH PBT                           |
| `ArtifactName` / `MountName` cleaning & schema validation                                                                   | `99b1423` (PR #75)                                               | `packages/contract/src/workspaces.pbt.test.ts`                      | Pure idempotence & schema PBT                              |
| `resolveArtifactStagingPaths`, `parseSyncDirective`, desk/outbox scanning, round-trip materialization & symlink fail-closed | `99b1423` (PR #75)                                               | `src/runtime/workspace.pbt.test.ts`                                 | Pure + disk round-trip PBT                                 |
| `foldRoom` associativity, snapshot hydration, `nextBatch`, terminal run immutability                                        | `67e43bb`, `99b1423`                                             | `packages/contract/src/room.pbt.test.ts`                            | Event-sourcing algebraic PBT                               |
| S3 SigV4 canonical query ASCII sort, XML lifecycle/CORS policy merge, transfer tickets & legacy fallback                    | `3fae9ba`, `0899dbc`, `60122da`                                  | `src/server/modules/images/object-store.pbt.test.ts`                | Protocol & XML idempotence PBT                             |
| Claim-Check image upload, atomic bind CAS, post-complete overwrite defense, transient 5xx & expiry GC                       | `6721a9f`, `cae0288`, `c702dbf`, `bea9c27`, `3fae9ba`            | `src/server/modules/images/claim-check.pbt.test.ts`                 | Stateful `fc.asyncModelRun` (Directory + Fake S3)          |
| Multi-gateway Virtual Room Actor leases, rollbacks, cold/warm sync, `clientMessageId` idempotency, initial admin race       | `3fae9ba`, `bea9c27`, `e27f0b3`, `24e25ff`, `5993363`            | `src/server/modules/rooms/room-actor.pbt.test.ts`                   | Stateful `fc.asyncModelRun` (PostgreSQL)                   |
| EventStream `Last-Event-ID` catch-up, replay-vs-notify races, gap healing                                                   | `3fae9ba`, `c702dbf`                                             | `src/server/event-stream.pbt.test.ts`                               | Stateful `fc.asyncModelRun` (PostgreSQL `LISTEN/NOTIFY`)   |
| Workspace sync & server-run mutual exclusion, stale claim reclaim, manifest CAS & artifact fencing                          | `99b1423` (PR #75)                                               | `src/server/modules/workspaces/workspace-sync-stateful.pbt.test.ts` | Stateful `fc.asyncModelRun` (PostgreSQL)                   |
| Which run a claim, a peek and each run list may return, in what order, and what the claimed row says                        | None, written against surviving mutants                          | `src/server/modules/runs/store.pbt.test.ts`                         | Queue model over the store (PostgreSQL)                    |
| Which machine a session, grace, program report or reconnect request changes, and only for its current session               | None, written against surviving mutants                          | `src/server/modules/runs/machine-sessions.pbt.test.ts`              | Model of three machines over the store (PostgreSQL)        |
| Multi-run per-agent FIFO outbox barriers, cancel finality, stale epoch fencing & reconnect                                  | `cae0288`, `3fae9ba`, `6a21f9f`, `77c0176`, `8bd5de0`, `7b611b6` | `src/server/modules/runs/outbox-fifo.pbt.test.ts`                   | Stateful `fc.asyncModelRun` (beyond TLA+'s 1-run bound)    |
| Stored-event `DATABASE_URL` / startup-var scrubbing, `webApi`/`machineApi` structural partition & org policy invariants     | `6d023b8`, `83dd101` (PR #72)                                    | `src/server/route-coverage.pbt.test.ts`                             | Structural & pure PBT                                      |

## Latent production bugs caught immediately by this suite

Introducing the 15 suites surfaced 10 real production defects with minimal shrunk counterexamples, all fixed alongside the suite:

1. `packages/contract/src/workspaces.ts` (`cleanArtifactName`): post-filter truncation to 160 codepoints could leave trailing `/`, trailing whitespace, `/.`, or `/..` traversal segments; fixed by re-sanitizing segments after truncation.
2. `src/runtime/workspace.ts` (`ensureExecutionWorkspace`): returned silently from `ensureSafeDir(rootPath)` on a symlinked root and then created `inbox`/`outbox`/`.pupa-scratch` inside the external symlink target; fixed by aborting when `rootPath` is not a real directory.
3. `src/runtime/runners/command-lookup.ts` (`within`): checked `!from.startsWith("..")` instead of `from !== ".." && !from.startsWith(".." + sep)`, letting workspace/scratch subdirectories like `..bin` bypass blocked-root checks.
4. `src/runtime/runners/command-lookup.ts` (`pathOutside`, `nodeResolvesInside`, `shimReachesBlocked`): fell back to the unresolved path on `ENOENT` for dangling symlinks pointing into workspace/scratch; fixed by following dangling symlink targets via `lstatSync`/`readlinkSync`.
5. `src/runtime/runners/confine.ts` (`fileToolVerdict`): lexical `join`/`relative` collapsed `symlink/..` before OS resolution and missed intermediate directory symlinks under `bypassPermissions`; fixed with a left-to-right POSIX segment walker recording traversed symlinks.
6. `packages/contract/src/room-runs.ts` (`reduceRoom`): `run.started` and `run.finished` lacked the `run.status.kind === "finished"` terminal guard already present on `run.waiting`/`run.recovering`/`run.resumed`.
7. `packages/contract/src/mentions.ts` (`blankCode`, inline code): single regex lacked `(?<!\`)` matching, prematurely closing on longer inner backtick runs (e.g. `` `a `` @a` ``).
8. `packages/contract/src/mentions.ts` (`blankCode`, fenced code): did not follow CommonMark §4.5 line-anchored `~~~` and backtick closing-fence rules, disagreeing with `react-markdown`.
9. `src/server/modules/runs/durable-runs.ts` & `src/server/modules/runs/store.ts` (`cancelRun` / `tombstoneDurableRunCancel`): draining the outbox before recording cancel could settle an offline unmaterialized run as `failed` instead of `cancelled` and mutate `cancel_requested = true` on already-finished rows.
10. `src/server/modules/workspaces/store.ts` (`claimPendingServerWorkspaceSyncs`): stale reclaim ordered pending and stale running rows together by `(created_at, id)` and allowed pending rows to start alongside an unfenced stale running row, causing split-brain active server syncs on both SQLite and PostgreSQL.

## Where non-PBT verification layers belong

Not every historical bug belongs in a random generator. Use the right guard for each defect class:

- **Exhaustive small-bound concurrency (`DurableRunCoordinator`)**: TLA+/TLC + live-code trace replay via `.claude/skills/verify-machine-hub/scripts/check-machine-hub.ts`.
- **Finite role/capability permission matrices (PR #72)**: exhaustive table matrix + mutation testing via `src/server/modules/orgs/org-permissions.test.ts`, `src/server/org-canary.test.ts`, and `scripts/flip-policy.ts`.
- **Wire compatibility & external CLI output formats (`1e5486a`, `fbb65a4`, `d722af7`)**: recorded golden fixtures in `packages/contract/src/fixtures/` and runner unit fixtures.
- **Module boundaries, file size caps & desktop packaging (`44785fa`, PR #77)**: static tests `scripts/boundaries.test.ts` and `scripts/desktop-payload.test.ts`.
- **Electron lifecycle, OS/PTY quirks, CSS contrast & layout (`c497c1f`, `8484ec3`, `09f2f6f`, `fadc81f`)**: Playwright E2E (`e2e/`), `e2e/contrast.spec.ts`, and `scripts/cli-compliance.test.ts`.
