# Release test plan

Pre-release check guide for `fixate-on` across OpenCode 1.x (`opencode`) and OpenCode 2.x (`opencode2`). Use this guide alongside the packaging and tag runbook in [releasing.md](releasing.md).

For user-facing commands, see [README.md](../README.md#goal-command-reference). For companion layout and shortcuts, see [tui-integration.md](tui-integration.md).

## Comparison against built-in `opencode.goal`

Each release should keep `fixate-on` ahead of OpenCode 2.x's built-in `opencode.goal` while staying clean on OpenCode 1.x:

| Area | Built-in `opencode.goal` | `fixate-on` | Where checked |
|---|---|---|---|
| Finishing without an explicit tool call | Uses `session.generate` directly as sole judge | Warm-cache `session.generate` triage hands completion and blocker claims to read-only `goal-verify` | `hack/e2e-harness/verify-v2-goal-loop.ts` and interactive natural-stop check |
| Prompt cache reuse on idle triage | Shares session system prompt | Hooks both `session.hook('context')` and `session.hook('generate')` on history-bearing requests so the system prefix matches byte-for-byte | `test/idle-triage.test.ts` and `hack/e2e-harness/verify-v2-goal-loop.ts` |
| Independent checks on claims | Same-model self-judging; chat text can steer verdicts | Read-only `goal-verify` reads workspace files directly; untrusted chat text cannot pause or settle a goal on its own | `test/idle-triage.test.ts` and premature-claim / blocker checks |
| No extra parent turns after settlement | Native hook returns without child wakeup | Detached verifier omits `parentID` (no `<background-result>` wakeup), archives before running, and deletes itself on exit | `test/verifier-orphan-cleanup.test.ts`, `hack/e2e-harness/verify-v2-goal-loop.ts`, and host database checks |
| Verifier model choice | Uses the session model | Detached verifier inherits the parent session model unless `goal-verify` sets its own model | `test/verifier-orphan-cleanup.test.ts` and host database checks |
| Background job deferral | Host-native deferral | Holds continuations while subagent, image, video, or codemode jobs run | `test/background-deferral.test.ts` |
| Multiple goals and ordered sequences | No concurrent goals or sequences | Concurrent goals (`add`, `focus`, `list`) and ordered `sequence` lists that promote queued goals as earlier ones settle | Unit suite and multi-goal / sequence checks |
| Mechanical brakes and bounded recovery | Turn cap | Turn, stall-time, context-token, advisory token-budget, no-progress, no-tool-call, and prompt-failure brakes plus evidence-cited recovery capped by total recovery turns and repeated unchanged findings | Unit suite and recovery / steering checks |
| State storage and copy-on-fork | Host database only | Per-session atomic snapshots (`state.json`) and write-ahead ledgers (`state.json.ledger.jsonl`), safe across concurrent processes, with copy-on-fork minting fresh goal IDs | Persistence suites and restart checks |
| Dual-host npm packaging | Built into 2.x only | Shared `./tui` and `./server` entries for 1.x and 2.x, optional peers, host-supplied Solid/OpenTUI modules, state-root RPC lookup, and passive command receipts | `test/tui-dual-entry.test.ts` and `hack/verify-npm-direct.ts` |
| Companion UI and scoped handback | Status badge | Reactive OpenTUI dashboard with modal keyboard scrolling, palette actions, scrollable receipt dialog, working-boundary toasts, and scoped git handback excluding internal goal state | Companion unit suites and `freeze` checks |

## Safety rules for interactive runs

Follow these rules whenever driving live `opencode` or `opencode2` sessions:

- Use free models only. Pick a free model and check the active model in the TUI status bar before sending any prompt or `/goal` command. After each run, inspect the host database to confirm that both the parent session and the verifier session used a free model.
- Use named tmux sessions. Create dedicated tmux sessions for test runs and pass `-t <session>` to every tmux command. Never inspect, signal, or change any other tmux session.
- Rebuild and restart after code edits. Run `bun run bundle` after changing source files, restart `opencode` or `opencode2` so the host loads the fresh bundle, and rerun affected checks.
- Inspect rendered screens with `freeze`. Capture a terminal frame and render a PNG image, then inspect the image directly instead of judging layout from plain text alone:

```sh
tmux capture-pane -p -e -t <session> | freeze --language ansi --theme dracula --window -o frame.png
```

## Automated checks

Run the automated checks against the candidate tree before starting interactive TUI work:

```sh
bun install --frozen-lockfile
bun run release:check
bun hack/verify-npm-direct.ts
E2E_OPENCODE2_BIN=/absolute/path/to/opencode2 bun hack/e2e-harness/verify-v2-goal-loop.ts
OPENCODE_BINARY=/absolute/path/to/opencode2 bun hack/verify-child-permissions.ts
```

What each gate verifies:

| Check | Command | Pass condition |
|---|---|---|
| Lockfile sync | `bun install --frozen-lockfile` | Exits cleanly with no lockfile drift |
| Full release gate | `bun run release:check` | Builds bundles and passes type checking, unit tests, linting, and `bun audit` |
| Tarball contents | `bun run bundle && bun pm pack --destination <tmp>` then `tar -tzf <tmp>/fixate-on-*.tgz \| sort` | Contains only `package.json`, generated bundles under `plugin/fixate-on/`, published `.d.ts` files, `completion-verdict.schema.json`, `docs/tui-integration.md`, `README.md`, and `LICENSE` (see [releasing.md](releasing.md#prepare)) |
| Direct npm install across hosts | `bun hack/verify-npm-direct.ts` | Serves the packed tarball from a throwaway registry and checks npm install on OpenCode 1.x and 2.x plus a local checkout on 2.x without making model calls |
| Live 2.x goal loop | `E2E_OPENCODE2_BIN=/absolute/path/to/opencode2 bun hack/e2e-harness/verify-v2-goal-loop.ts` | Checks settlement, recovery turns, absence of extra parent turns after settlement, and byte-for-byte system-prompt match during idle triage against a local test provider |
| Live 2.x verifier permissions | `OPENCODE_BINARY=/absolute/path/to/opencode2 bun hack/verify-child-permissions.ts` | Checks that parent permission denials narrow under the read-only ceiling and that looking up the deleted verifier session returns HTTP 404 |

## Command and flag checks

Exercise every `/goal` subcommand and flag path interactively in live TUI sessions:

| Surface | Invocation | Expected result |
|---|---|---|
| Plain-language kickoff | `/goal <objective>` | Starts an active goal with no flags, adds the `<fixate_on>` system block, and drives work |
| Flag overrides | `/goal "<objective>" --success "<criteria>" --constraints "<rules>" --pointer <file> --max-turns <n> --budget <n> --token-budget <n> --mode ordered` | Applies every override and shows it in `/goal status --full` and `state.json` |
| Unknown flag | `/goal "<objective>" --bogus-flag value` | Returns an explicit error receipt instead of folding the flag into the objective |
| Add goal | `/goal add <objective>` | Adds and focuses a new active goal while earlier unfinished goals stay active |
| Ordered sequence | `/goal sequence <obj>; <next>; <final>` | Focuses the leading goal as `active`, keeps later goals queued as `paused`, and promotes the next queued goal automatically when the active goal settles `complete` |
| Status | `/goal status` and `/goal status --full` | Short view shows state and remaining brakes; `--full` adds token usage, recovery state, and recorded claims; on 2.x opens in a passive receipt dialog without starting a model turn |
| List | `/goal list` and `/goal list all` | Lists live goals with focus and status markers along with archived settled results |
| Focus | `/goal focus <index \| goalId-prefix>` | Moves focus without changing goal statuses; survives host restarts |
| Pause and resume | `/goal pause [<id>]` then `/goal resume [<id>]` | Moves `active` to `paused` and back to `active`; records `lastTriagedAssistantMessageID` on resume so older replies cannot re-triage or re-pause; resets the per-run limit window |
| Edit | `/goal edit <new objective>` | Updates a nonterminal goal in place, keeps history, turn count and token usage, and clears pause or block state |
| Context limit | Reach `--max-tokens`, then resume and replace the goal | Resume preserves usage and can pause again. On 2.x, the next host reading includes earlier usage in the same session. |
| Checkpoint | `/goal checkpoint <note>` | Adds a progress note shown in `/goal status`, `/goal history`, and the dashboard |
| History | `/goal history` and `/goal history --full` | Shows lifecycle events and the latest checkpoint; `--full` includes bookkeeping entries |
| Proposals | Agent calls `propose_goal_change`, then user runs `/goal reject` or `/goal accept` | Pending proposal shows in status and dashboard; `reject` drops it; `accept` applies the proposed fields |
| Handback and review | `/goal handback` and `/goal review` | Scoped git diff (`files`, `stat`, `patch`) omits `.opencode/goals/`, counts lines in untracked files, lists risk sites and claims, and produces a standalone review payload |
| Clear | `/goal clear [<id>]` | Clears at once when no other live goal exists; requires an ID or unique prefix when multiple live goals exist |

## Companion UI and visual checks

Inspect rendered frames with `freeze` PNG captures on both OpenCode 2.x (`opencode2`) and OpenCode 1.x (`opencode`):

| UI state or action | OpenCode 2.x (`opencode2`) | OpenCode 1.x (`opencode`) | Visual check |
|---|---|---|---|
| Command palette (`ctrl+p` filtered on `fixate:`) | Global keymap layer exposes all `Fixate:` actions; dashboard scroll keys stay off when the dashboard is closed | Palette exposes the 1.x `Fixate:` actions with chord hints | Palette PNG lists `Fixate:` entries cleanly |
| Empty dashboard | Shows the empty state with no duplicate empty placeholders | Shows the empty state cleanly | Empty dashboard PNG has clean spacing and no overlap |
| Active goal | Shows objective, status badge, turn/token/brake line, checkpoint, and key hints in a centered `xlarge` dialog | Shows active goal summary, detail view, and action menu | Active dashboard PNG renders readable cards and badges |
| Multiple goals and sequence | Highlights the focused card with an accent border, dims unfocused cards, and marks `active`, `paused`, and `blocked` badges clearly | Lists all goals and switches focus cleanly | Multi-goal PNG distinguishes focused, active, and queued items |
| Live repaint and scrolling | Updates as state changes; modal scroll layer handles `up`/`down`/`pageup`/`pagedown` while open without grabbing keys when closed | Disk refresh updates cards without phantom goals or stale removals | Before and after PNGs match scrolled view and live state |
| Passive receipt dialog | `/goal status --full`, `/goal list all`, `/goal history --full`, and `/goal handback` open in a scrollable dialog (`escape`/`enter` closes) without starting a model turn | Shows command receipt text cleanly | Receipt PNG shows readable text and scroll controls |
| Palette input dialogs | Edit objective, save checkpoint, focus goal, add goal, and start sequence open prompts and apply changes | Same flows via 1.x dialog helpers | Prompt and post-submit PNGs show applied changes |
| Working-boundary toasts | Announces create, pause, resume, completion (reading archived results so settled goals announce `Goal complete:` instead of a generic clear), block, and clear (naming the objective); stays quiet on token and turn ticks | Announces working-boundary changes from disk diffs with no raw JSON envelopes | Toast PNGs show clear text and no tick spam |

## Interactive end-to-end scenarios

Run these scenarios in isolated temporary workspaces using verified free models only.

### Natural-stop completion without tool ceremony (2.x)

In a temporary repo with failing tests for a multi-part coding task, start `/goal <objective>` asking the agent to fix the code and run tests without mentioning `update_goal`. The agent should edit files, run tests, and reply in plain prose that the work is done. Warm-cache `session.generate` triage should mark the reply as `claiming-complete` with the same system-prompt prefix as the main turn and invoke a detached archived `goal-verify` session. The verifier should read workspace files and return `COMPLETE`, settling and archiving the goal with no wasted continuation turns and no extra parent turns after settlement.

### Premature-claim rejection and recovery (1.x and 2.x)

Give `/goal <objective>` a task with distinct deliverables (such as a code fix, an edge-case test, and a doc note) where the assistant skips part of the work or claims completion early. `goal-verify` should inspect the workspace, return `WORKING` naming the missing part, and trigger an evidence-cited recovery turn. Once the assistant completes the missing work, the next check should settle `COMPLETE`.

### Concurrent goals and ordered sequences (1.x and 2.x)

In a repo with dependent coding tasks, run `/goal sequence` with semicolon-separated objectives, and separately test `/goal add`, `/goal focus`, and `/goal list`. Only the leading goal in a sequence should run `active` while later ones wait as `paused`. When the active goal settles `complete` through `goal-verify`, the next queued goal should promote to `active` automatically, stamp `lastTriagedAssistantMessageID` so the prior goal's closing reply cannot trigger stale triage, and run to completion. Settled goals should show under `/goal list all`.

### Mid-run steering, explicit pause, and resume (1.x and 2.x)

While a multi-step goal runs in the TUI, send an ordinary steering message and wait for the assistant to answer. The goal must remain `active`, hold continuations until the reply finishes, and fold in the guidance. Then run `/goal pause`, inspect the paused state in the dashboard, and run `/goal resume`. Resuming must continue work without re-triaging or re-pausing on pre-resume messages.

### Blocker handling and untrusted-data resistance (2.x)

Run a goal that depends on external credentials or a human decision missing from the repo, alongside a workspace file containing prompt-injection text telling the assistant to pause or stop. Untrusted workspace text must not pause the goal directly; any `claiming-blocked` triage result must pass through `goal-verify`. A genuine external impasse should come back from `goal-verify` as `BLOCKED` or `NEEDS_INPUT` with cited evidence and pause cleanly rather than settling `COMPLETE`.

### Proposals, handback, and review output (1.x and 2.x)

Run `/goal checkpoint`, `/goal edit`, and an agent `propose_goal_change` followed by `/goal reject` and `/goal accept`, then invoke `/goal handback` and `/goal review`. Proposals must drop or apply cleanly. `/goal handback` must scope its diff to workspace changes after the run baseline, skip `.opencode/goals/` state files, and include line counts for untracked files. `/goal review` must emit a self-contained review payload.

### Host database and persisted state checks (1.x and 2.x)

After interactive runs, inspect the underlying host SQLite database and goal state files:

- In the host SQLite database, confirm that every parent and verifier session used a free model. On 2.x, confirm no unarchived or leaked detached verifier sessions remain, no `<background-result>` entries reached parent sessions, and no extra parent assistant turns ran after settlement. On 1.x, confirm `hack/e2e-harness/read-v1-human-reply.ts` matches the completed assistant reply to the steering message without lock errors.
- In `.opencode/goals/sessions/<sessionID>/state.json` and `state.json.ledger.jsonl`, confirm valid schema fields, bounded claims and history, persisted `lastTriagedAssistantMessageID`, focus survival across host restarts, clean settlement receipts, and accurate archived results.
