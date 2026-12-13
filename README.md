# fixate-on

A session-scoped goal-tracking plugin for [OpenCode](https://opencode.ai/). Run `/goal <objective>` in plain language (no flags required) to keep an objective in context, automatically continue the session when the assistant goes idle, check completion claims with a judge before settling, and stop when a brake is reached.

Completion claims require an attestation from a verifier (by default, a read-only judge subagent). Rejected claims trigger bounded recovery continuations listing the remaining issues, and operational verifier errors are recorded as faults and retried with backoff. Mechanical brakes (turn, stall, token, no-progress, no-tool-call, and prompt-failure limits) stop continuations without marking the goal complete or blocked.

Supports OpenCode 1.x (`opencode`) and OpenCode 2.x (`opencode2`). See [Compatibility](#compatibility) for runtime and experimental-hook requirements.

## Installation

On OpenCode 1.x (`opencode`), register `fixate-on` in `opencode.json`:

```json
{
  "plugin": ["fixate-on"]
}
```

On OpenCode 2.x (`opencode2`), run:

```sh
opencode2 plugin add fixate-on
```

That writes `"plugins": ["fixate-on"]` to your global `opencode.json`, and also loads the TUI companion. Either way, the plugin registers the `/goal` command, the `goal` agent, and the read-only `goal-verify` subagent automatically. On 1.x the [TUI companion](#tui-companion) is one further, optional entry.

### OpenCode 1.x vs 2.x

One `fixate-on` package supports both OpenCode 1.x (`opencode`) and OpenCode 2.x (`opencode2`), with these config differences:

| Setting | OpenCode 1.x (`opencode`) | OpenCode 2.x (`opencode2`) |
|:---|:---|:---|
| Server plugin key | `plugin` (string or `[spec, options]`) | `plugins` (string or `{ "package", "options" }`) |
| Local checkout target | File path to the built bundle (`.../plugin/fixate-on/plugin.js`) | The repository directory (file paths fail with `configured plugin path must be a directory`) |
| `/goal` command | Auto-registered and intercepted via `command.execute.before` | Registered via `command.transform` (overrides built-in `opencode.goal`); explicit `command.goal` is the fallback for older builds |
| Agents (`goal`, `goal-verify`) | Registered by the `config` hook | Registered by `agent.transform` |
| TUI companion | `tui.json` `plugin` array (`fixate-on`) | Loaded automatically with the server plugin |
| Permission key (shared config) | `permission` (map) | `permissions` (also accepts 1.x `permission`) |

If you share one `opencode.json` across both versions, keep the 1.x singular keys (`plugin` and `permission`). OpenCode 2.x accepts and migrates them, whereas checked 1.18.x releases silently drop `plugins` and `permissions`.

### `/goal` on OpenCode 2.x

OpenCode 2.x does not expose `command.execute.before`. Instead, the plugin registers `/goal` through `command.transform` (overriding the built-in `opencode.goal`), so `/goal` works without extra command configuration on current 2.x builds.

On older 2.x builds where `command.transform` is unavailable, add `command.goal` to `opencode.json` to route arguments through the `goal-command` tool:

```json
{
  "command": {
    "goal": {
      "description": "Run a goal loop for the objective",
      "template": "Call the goal-command tool exactly once with its subcommand parameter set verbatim to: $ARGUMENTS\nDo not summarize, do not ask for confirmation, and do not perform any other work. Reply with only the tool output.",
      "agent": "build"
    }
  }
}
```

On OpenCode 1.x this template is unnecessary because `command.execute.before` intercepts `/goal` first, though keeping it in a shared config is harmless.

On 2.x, reporting commands and lifecycle receipts use the host's passive event channel so they do not enter the model inbox or start a turn, including while the model is busy. The 2.x TUI companion displays receipts in a dialog for the current session and as session-scoped toasts for other sessions or notices (see [passive command receipts](docs/tui-integration.md#passive-command-receipts-on-2x)). Older hosts without passive RPC require a configured `goalMessenger` option, or the command returns an output-delivery error containing its result. Calls through the `goal-command` tool return output through the standard tool channel.

### TUI companion

The optional TUI companion adds an interactive dashboard, command palette actions (`ctrl+p` → `fixate:`), keyboard shortcuts, and lifecycle toasts.

On OpenCode 2.x the companion loads automatically with the server plugin; nothing else needs configuring. The host does not pass the server entry's options to the companion, so the companion asks the server plugin which state directory it uses. Add an entry to `cli.json` (`~/.config/opencode/cli.json`) in two cases only: to set companion options such as `logLevel`, or when the TUI connects to a server on another machine or with a different package cache. The host does not install a server's plugins for the TUI in that second case:

```json
{
  "plugins": [
    { "package": "fixate-on", "options": { "logLevel": "info" } }
  ]
}
```

On OpenCode 1.x, add the same package name to `tui.json` (`~/.config/opencode/tui.json` or `$OPENCODE_TUI_CONFIG`), separate from `opencode.json`:

```json
{
  "plugin": [
    ["fixate-on", { "logLevel": "info" }]
  ]
}
```

Use the bare package name in both files. Both hosts parse a subpath such as `fixate-on/tui` as GitHub shorthand and try to clone a repository.

If you change the persisted state directory, see [Persistence and state root](#persistence-and-state-root). See [`docs/tui-integration.md`](docs/tui-integration.md) for dashboard usage and keyboard shortcuts.

### Local source

Build the bundles first with `bun run bundle` (`plugin/fixate-on/` is generated, gitignored output; keep test files out of OpenCode's auto-loaded plugin directory).

On OpenCode 1.x, point `plugin` in `opencode.json` at the built server bundle, and `plugin` in `tui.json` at `tui.js` beside it:

```json
{
  "plugin": ["file:///absolute/path/to/fixate-on/plugin/fixate-on/plugin.js"]
}
```

On OpenCode 2.x (2.2.0 and later), point `plugins` in `opencode.json` at the repository directory. The host resolves the server and companion through `package.json`, as it does for an npm install:

```json
{
  "plugins": [
    {
      "package": "file:///absolute/path/to/fixate-on",
      "options": {}
    }
  ]
}
```

Earlier 2.x builds ignore `exports` in a local directory. There, use a directory with a `server.js` that re-exports `plugin/fixate-on/plugin.js` and a `tui.js` that re-exports `plugin/fixate-on/tui.js`.

## Examples

Start with a plain-language objective and add flags only when you want explicit overrides:

```sh
# Plain-language goal using default brakes
/goal fix the failing tests and confirm the suite passes

# Override turn, stall-duration, and context-token brakes
/goal "migrate class components to functional" --max-turns=20 --max-minutes 60 --budget 400k

# Add success criteria, constraints, and a live file pointer
/goal "ship the release" --success "tests pass, changelog updated" --constraints "do not modify the public API" --pointer SPEC.md

# Queue an ordered multi-goal pipeline
/goal sequence build the parser; write unit tests; update docs
```

Inspect or manage goals while a session is running:

```sh
/goal status           # State summary, remaining brakes, and next step
/goal status --full    # Usage breakdown, recovery counters, and recorded claims
/goal pause            # Pause the focused goal
/goal resume           # Resume with a fresh per-run limit window
/goal handback         # Scoped diff, known risks, recorded claims, and review payload
```

## `/goal` Command Reference

Plain language is the primary interface (`/goal <objective>` works without flags). Subcommands and per-goal flags provide lifecycle control and optional overrides.

### Subcommands

| Command | Behavior |
|:---|:---|
| `/goal <objective> [flags]` | Sets or replaces the focused goal in the current session. |
| `/goal add <objective> [flags]` | Creates and focuses a new goal while leaving existing unfinished goals active. |
| `/goal sequence <obj1>; <obj2>` | Replaces the session’s live goals with an ordered pipeline. Separate objectives with `;` or newlines. The first runs immediately. Successors wait for their predecessors to reach `complete` or `budgetLimited`. |
| `/goal status [--full \| --verbose]` | Shows a plain-language state summary, remaining brakes, and next step. `--full` or `--verbose` adds the usage breakdown, recovery counters, and recorded claims. Alias: `info`. |
| `/goal list [all]` | Lists numbered live goals with IDs and the per-session archive, with state markers (`focused` = selected for commands, `idle` = active between turns, `background` = waiting or stopped). Alias: `ls`. |
| `/goal focus <number \| goalId>` | Switches which goal bare commands and the TUI target. Persisted on disk without altering goal status; unfocused active goals keep running. |
| `/goal pause [<goalId>]` | Pauses the focused or named goal while retaining its state and history. |
| `/goal resume [<goalId>]` | Resumes a paused or blocked goal and resets its turn and stall windows. The objective, token usage and history are preserved. |
| `/goal edit <new objective>` | Revises the focused goal's objective in place, preserving turn count, token usage, limits and history and clearing paused or blocked state. |
| `/goal checkpoint <note>` | Records a progress note on the focused goal. |
| `/goal history [--verbose \| --full]` | Displays the lifecycle event trail and latest progress note. `--verbose` and `--full` include bookkeeping entries. Alias: `log`. |
| `/goal accept [proposalId]` | Applies the focused goal's pending proposal from `propose_goal_change` (objective, success criteria, constraints, and artifact pointers) and clears it. If `proposalId` is supplied, it must match. Alias: `accept-proposal`. |
| `/goal reject [proposalId]` | Discards the focused goal's pending proposal without changing the goal. If `proposalId` is supplied, it must match. Alias: `reject-proposal`. |
| `/goal handback` | Returns the handback deliverable for the focused goal: scoped reviewable diff (files, stat, patch), known risks, recorded claims, and external review payload. |
| `/goal review` | Returns only the external review payload from the focused goal's handback deliverable. Alias: `review-payload`. |
| `/goal clear [<goalId>]` | Removes live goal state and saved status. Clears immediately when one live goal exists; when multiple live goals exist, requires `<goalId>` (or a unique prefix). Aliases: `stop`, `off`, `reset`, `none`, `cancel`. |

Commands that accept `<goalId>` (`pause`, `resume`, `focus`, `clear`) match a full ID or a unique prefix. For `focus`, `pause`, and `resume`, an in-range list number takes precedence over a numeric prefix. Use the full ID to avoid a collision. Ambiguous prefixes return an error.

### Per-goal flags

Flags accept `--flag value` or `--flag=value`. Quote multi-word values and objectives containing literal flags, as in `/goal "Document --max-turns 5"`. The 4,000-character limit applies separately to the objective, success criteria, constraints and each artifact pointer. Unknown flags, missing values, invalid modes and malformed limits fail before replacement. Counts and durations require whole numbers. Budget suffixes may include decimals if the result is a whole number of tokens.

| Flag | Description |
|:---|:---|
| `--success <text>` | Success criteria injected alongside the objective. Alias: `--success-criteria`. |
| `--constraints <text>` | Constraints or non-goals to respect. Alias: `--non-goals`. |
| `--pointer <file>` | Artifact pointer; injects live file content into every continuation without editing the goal text. Repeatable and comma-separated. Aliases: `--pointers`, `--artifact-pointer`, `--artifact-pointers`. |
| `--mode <normal\|ordered>` | Prompt mode for a single goal (`default: normal`; `ordered` preserves step order within the objective). |
| `--max-turns <n>` | Continuation turn ceiling (cannot be raised by agent tools). |
| `--max-minutes <n>` | Stall brake in minutes (time without progress). |
| `--max-duration-ms <n>` | Stall brake in milliseconds (time without progress). |
| `--max-tokens <n>` | Cumulative context-token ceiling (cannot be raised by agent tools). |
| `--budget <n>` | Shorthand for `--max-tokens`; accepts `k` and `m` suffixes (for example, `100k`, `1.5m`). |
| `--token-budget <n>` | Charged-token limit, also accepting `k` and `m`. When usage reaches the limit, the next eligible idle settles the goal as `budgetLimited`. Omit for no charged-token limit. |
| `--cooldown-ms <n>` | Minimum delay between continuations in milliseconds (`0` = no delay). |
| `--no-progress-threshold <n>` | Output-token floor for a stalled turn (`0` = disable no-progress heuristic). |
| `--no-progress-turns <n>` | Consecutive stalled low-output turns before pausing (`0` = pause on first). |
| `--no-tool-turns <n>` | Consecutive tool-free continuation turns before pausing (`0` = disabled). |
| `--max-recovery-turns <n>` | Total bounded recovery turns before pausing with `recovery exhausted` (`default: 12`). |
| `--max-unchanged-results <n>` | Consecutive unchanged verifier results before pausing with `recovery exhausted` (`default: 3`). |
| `--max-blocked-turns <n>` | Consecutive `update_goal {status: "blocked"}` calls required before `blocked` is accepted (`default: 3`). |
| `--verbose` | Renders verbose command output (alias for `--full` on `/goal status`). |

## How It Works

### Sessions, concurrent goals, and forks

Goals are **session-scoped**: each goal belongs to one session and is stored in that session's state file. Sharing a single goal across two sessions is rejected.

Each active goal can continue when the session goes idle, including unfocused goals. `/goal <objective>` replaces the focused goal, `/goal add <objective>` adds and focuses a new goal while keeping prior goals active, and `/goal focus <number | goalId>` changes which goal bare commands and the TUI target. In an ordered pipeline, completing a step or exhausting its charged-token budget promotes and focuses the next queued step. Selecting another card preserves that order. Replacing a queued step keeps its position and waits for earlier steps. Clearing a step does not advance the queue. If no earlier step can start it, use `/goal list` and `/goal resume <goalId>` on the first queued step. Attachments require an immediate kickoff.

When a session is forked, live goals are copied into the fork with new `goalId` values while the parent session keeps its own goals. Copies preserve the objective, success criteria, constraints, artifact pointers, mode, and brake settings; turn counts, token usage, recovery and fault counters, blocked streaks, claims, and pending intents start empty. Settled goals (`complete`, `budgetLimited`) are not copied. On OpenCode 2.x, a durable `session.forked` event carries `parentID` and the fork boundary, triggering the copy automatically. On OpenCode 1.x, forks are created as unrelated top-level sessions without a `parentID`; because the plugin does not guess ancestry from session titles, 1.x forks start without copied goals.

If the host cannot read a session (for example, after deletion), failed reads never trigger continuations. After `maxPromptFailures` consecutive failures, the goal pauses with a receipt (`session not found` or `auto-continue failures`).

### Continuation loop and user intervention

Active goals are injected into the primary system prompt as user-provided task data, separate from system, developer, tool, and repository policies. Paused goals contribute a hold instruction with the objective withheld. An explicit pause requires `/goal resume`. Restart recovery, queued steps and background waits can resolve automatically.

When the session goes idle, the plugin waits `minDelayMs` and checks that the session is still idle and that no human message, newer assistant turn, Plan-agent switch, rejected permission, abort, or provider error intervened. Continuations preserve the initiating turn's agent, provider/model, and variant. If OpenCode reports itself busy, the plugin defers the continuation without consuming turn budget and retries on the next idle, bounded by `maxPromptFailures`.

On OpenCode 2.x a native idle that reports a running subagent, image, video or code job holds continuation. A job still outstanding after 15 minutes pauses automatic continuation once the parent is idle. A new job in the same child session gets a fresh wait. Other jobs keep their own deadlines. When the host starts another primary turn or reports an idle with no blocking jobs, the plugin lifts this automatic pause without resetting limits. Use `/goal pause` to keep the goal paused.

Sending an ordinary message while a goal is active yields the turn to you. The goal stays **active**, with its objective in the system prompt. The plugin cancels pending continuations and invalidates outstanding completion decisions; OpenCode handles steering the running turn. The loop continues automatically on the next idle after the host has answered your latest message. Direct replies restart the consecutive no-progress and no-tool-call streaks without resetting accumulated turns or token usage.

- Whole-message stop imperatives (`"stop"`, `"pause"`, `"hold off"`, matched conservatively so mixed instructions like `"stop the server then fix tests"` remain normal steering) pause with `explicit pause` and require `/goal resume`. An explicit stop also requests host interruption when a plugin prompt is in flight.

Messages queued by the host also leave the goal active. The plugin records a notice and history entry, and continues the loop once the turn settles.

Automatic continuation waits while an undo is staged, so `/redo` can still restore the messages. `/goal resume`, or any other goal command that starts work, makes the undo permanent and starts a turn, as sending a message does. On OpenCode 1.x every goal command does this, because the host runs it as a prompt.

> A goal persisted as `paused` with the legacy `user intervention` stop reason — from an older plugin version whose message handling paused goals — is not resumed automatically. Run `/goal resume` to continue it.

When OpenCode compacts a session, the plugin injects a summary reconstructed from persisted goal state (objective, status, budget usage, recent progress notes, and lifecycle trail) so the goal survives compaction. Because session context is shared, token usage accrues to every unfinished goal in the session.

The context limit (`--max-tokens` or `--budget`) requests a wrap-up as usage approaches the ceiling, by default at 80%. Reaching a turn, stall or context limit pauses the goal and requests a final summary when the host is free. `/goal resume` resets the turn and stall windows. Context usage survives compaction, edit and resume, so an exhausted goal can pause again immediately.

OpenCode 1.x reports context usage per message. The plugin keeps the largest reading in each compaction window and adds those readings together. OpenCode 2.x reports a running session total that includes earlier work in the same session. Start a new session for fresh context. To keep working here, focus the goal and replace it with `/goal <objective> --max-tokens <n>`, choosing a limit above current usage.

The separate `--token-budget` counts input, cache writes, output and reasoning. On OpenCode 2.x the budget starts at the session usage recorded when the goal is created. The context limit still includes earlier work. Exhaustion is terminal.

### Completion verification

The working agent runs workspace checks with its own tools. The plugin does not execute shell commands, Makefile targets, or test suites as verifiers. Every `update_goal {status: "complete"}` claim is evaluated by a judge. On OpenCode 2.x, when an active session stops naturally without calling `update_goal`, warm-cache idle triage (`languageTriage`, enabled by default) checks whether the final reply claims completion or a blocker and hands those claims to the same judge rather than pausing or settling directly.

The completion gate selects one verifier in this order:

1. Custom `judge` callback: if configured (`async ({ goal, sessionID, latestText }) => ({ approved, reason })`), it takes precedence over the built-in judge.
2. Built-in child-session judge (`childSessionJudge` enabled by default): spawns an isolated session running the hidden `goal-verify` subagent bound to the workspace directory, restricted to `read`, `glob`, and `grep` (`bash`, `edit`, and `write` are denied). On OpenCode 2.x, when session deletion is available, the verifier runs in a detached archived session that inherits the parent session's model (unless `goal-verify` configures its own), avoids `<background-result>` wakeups in the parent, and deletes itself on exit.
3. No judge (`childSessionJudge: false` and no custom `judge`): after bounded attempts, the goal settles as unattested with stop reason `completed (no attestation could be obtained)` so queued sequence goals behind it can proceed.

Verdicts and faults update goal state as follows:

- `COMPLETE`: settles and archives the goal as `complete`.
- `WORKING`: drives bounded recovery continuations citing the failed evidence and remaining requirements. If cited evidence is later shown to be wrong, the plugin records a visible retraction.
- `BLOCKED` or `NEEDS_INPUT`: pauses the goal for user input with the judge's findings.
- `CANCELLED`: settles the goal as an authorized cancellation.
- Attestation fault (provider error, timeout, or missing child-session ID): recorded as a fault and retried with backoff as a forced continuation; it does not settle or reject the goal.

Recovery is bounded by both `--max-recovery-turns` (default `12`) and `--max-unchanged-results` (default `3`, counting consecutive unchanged verifier results for the same workspace state). New workspace changes reset the consecutive-unchanged counter while still counting toward the total recovery budget. Exhausting either bound pauses the goal with stop reason `recovery exhausted` and never synthesizes `COMPLETE`.

See [Plugin options](#plugin-options) to configure `childSessionJudge`, `judge`, and `judgeOptions`.

### Agent tools and goal statuses

Completion and blocking use structured agent tools (`registerTools: true`). If `registerTools` is `false`, active goals pause with a visible notice instead of continuing without tools.

| Tool | Arguments | Behavior |
|:---|:---|:---|
| `get_goal` | _(none)_ | Returns the focused goal, remaining token and completion-budget details, or `null` if no goal is focused. |
| `create_goal` | `objective` (string), `token_budget` (optional positive integer) | Creates an active goal when no unfinished goal exists. The optional charged-token limit has the same terminal effect as `--token-budget`. |
| `update_goal` | `status` (`"complete"` \| `"blocked"`) | Records a claim on the focused goal. A queued step cannot accept a claim. Use `focus_goal` to select the running step first. |
| `list_goals` | _(none)_ | Lists all goals in the current session. |
| `focus_goal` | `goal_id` (string) | Changes the focused goal in the current session. |
| `propose_goal_change` | proposal fields | Records a pending proposal for user review via `/goal accept` or `/goal reject`. Agents cannot raise turn or token ceilings directly. |
| `goal-command` | `subcommand` (string) | *(OpenCode 2.x)* Routes `/goal` invocations into plugin state when wired through `command.goal`. |

Goal statuses are `active`, `paused`, `blocked`, `budgetLimited`, and `complete`:

- `complete` and `budgetLimited` are terminal. A `budgetLimited` goal stays visible across restarts until cleared. It cannot be resumed, paused, or moved to `blocked`, and does not block `create_goal`.
- Calling `update_goal {status: "complete"}` records a pending claim. The completion gate evaluates it after the step finishes. For local checks, cite the exact non-sensitive command and result in the final reply so the judge can match the recorded run.
- Calling `update_goal {status: "blocked"}` captures the blocker reason from the assistant's latest turn text and rejects the transition until the same blocker recurs `maxBlockedTurns` consecutive times (default `3`, configurable via `--max-blocked-turns`). The streak persists across idle turns when re-asserted and resets on `/goal resume` or any non-blocked turn.

## Configuration & Persistence

### Persistence and state root

By default (`persistState: true`), each session persists its goals to `.opencode/goals/sessions/<sessionID>/state.json` and a lifecycle ledger to `state.json.ledger.jsonl` (mode `0600` inside an owner-only directory). Add `.opencode/goals/` to `.gitignore`.

State root resolution follows this precedence order:

1. `stateRoot` plugin option
2. `FIXATE_ON_STATE_ROOT` environment variable
3. `<cwd>/.opencode/goals`

On OpenCode 2.x the companion asks the server plugin for its resolved state root, so `stateRoot` needs setting only on the server entry in `opencode.json`. A `stateRoot` on the companion's own `cli.json` entry overrides that answer. If the server plugin does not answer, the companion falls back to `FIXATE_ON_STATE_ROOT`, then the default. On OpenCode 1.x the two entries resolve the root independently: pass the identical `stateRoot` to both, or set `FIXATE_ON_STATE_ROOT`.

After a restart, active goals enter recovery. Once the host uses that session again, its next eligible idle resumes the interrupted work with the existing budget. Opening a workspace alone does not restart other sessions. Explicit pauses survive a restart.

Multiple OpenCode processes can share one worktree. While another process owns a session, the plugin can show its saved goals and refuses changes to that session. Once the owner exits, changes can resume if the saved state is unchanged. If it changed, reload the plugin and check the current goals before retrying.

### Plugin options

Example option overrides in `opencode.json` (on OpenCode 2.x, pass them under `plugins: [{ "package": ..., "options": { ... } }]`):

```json
{
  "plugin": [
    [
      "fixate-on",
      {
        "maxTurns": 20,
        "maxTokens": 400000
      }
    ]
  ]
}
```

When `maxTurns` or `maxTokens` is `0`, the limit is disabled and renders as `unlimited`.

| Option | Default | Description |
|:---|:---|:---|
| `maxTurns` | `0` | Continuation turn ceiling (`0` = unlimited). |
| `maxDurationMs` | `1800000` | Stall brake in ms (30 minutes): time since last progress (completed assistant turn or output-token increase, measured from goal creation before first progress). |
| `maxTokens` | `0` | Cumulative provider-reported context-token ceiling (`input + output + reasoning + cache read + cache write`; `0` = unlimited). |
| `minDelayMs` | `1500` | Minimum delay in ms before sending a continuation after idle. |
| `maxRecentMessages` | `50` | Number of recent session messages scanned to locate the latest assistant turn before continuing. |
| `noProgressTokenThreshold` | `50` | Output-token floor for treating a turn as stalled. |
| `noProgressTurnsBeforePause` | `3` | Consecutive stalled low-output turns (with no meaningful progress-note change) before pausing. |
| `noToolCallTurnsBeforePause` | `3` | Consecutive tool-free continuation turns before pausing. Set to `0` for prose-only workflows. |
| `budgetWrapupRatio` | `0.8` | Fraction of a positive `maxTokens` ceiling at which to send a wrap-up warning (disabled when `maxTokens` is `0`). |
| `maxPromptFailures` | `3` | Consecutive prompt dispatch failures, deferrals, or host state read failures before pausing. |
| `kickoffDelayMs` | `2500` | Delay in ms before the one-shot OpenCode 1.x kickoff probe fires after `/goal` activates a goal. |
| `warnTurnsRemaining` | `3` | Remaining turns threshold for appending a low-limit warning to continuation prompts. |
| `warnDurationMsRemaining` | `60000` | Remaining stall-brake ms threshold for appending a low-limit warning. |
| `warnTokensRemaining` | `25000` | Remaining context-token threshold for appending a low-limit warning. |
| `childSessionJudge` | `true` | Enables the built-in read-only `goal-verify` child-session judge. |
| `judge` | _(none)_ | Custom callback `async ({ goal, sessionID, latestText }) => ({ approved, reason })` that takes precedence over `childSessionJudge`. |
| `judgeOptions.timeoutMs` | `1800000` | Maximum wait in ms (30 minutes) for the built-in judge. Set to `0` to disable the plugin timer (host and provider timeouts still apply). On timeout, the child session is aborted and deleted and an attestation fault is recorded. |
| `judgeOptions.failurePolicy` | `"reject"` | Fault handling for the built-in judge. `"reject"` fails closed on attestation faults; `"approve"` synthesizes a `WORKING` verdict (never `COMPLETE`) so bounded recovery continues. Ignored when a custom `judge` is set. |
| `persistState` | `true` | Persists session goals and ledgers to disk. |
| `stateRoot` | `".opencode/goals"` | Directory for persisted goal state (see [Persistence and state root](#persistence-and-state-root)). |
| `ledgerMaxBytes` | `2 MiB` | Size limit for each per-session `.ledger.jsonl` file before rotation. |
| `ledgerRetentionFiles` | `3` | Rotated `.ledger.jsonl` generations retained (`0` discards the active ledger at the size limit). |
| `resultRetentionMs` | `604800000` | Duration in ms (7 days) that settled goal summaries remain visible in `/goal status`. |
| `maxStoredResults` | `10` | Maximum number of settled goal summaries retained in memory. |
| `commandName` | `"goal"` | Slash command name owned by the plugin (leading slash tolerated; user-facing hints follow this name). |
| `registerCommand` | `true` | Registers the slash command (`command.execute.before` on 1.x, `command.transform` on 2.x). |
| `registerTools` | `true` | Registers the agent-facing goal tools. |
| `registerAgents` | `true` | Registers the `goal` and `goal-verify` agents (`config` hook on 1.x, `agent.transform` on 2.x), preserving existing agents with those names and leaving the default agent unchanged. |
| `goalAgentName` | `"goal"` | Name for the auto-registered goal agent. |
| `verifierAgentName` | `"goal-verify"` | Name for the auto-registered read-only verifier subagent. |
| `idlePoller` | `true` | Checks for missed idle events and overdue background waits. Disabling it leaves those waits dependent on host events. |
| `idlePollerIntervalMs` | `5000` | Interval between fallback checks. |
| `idleQuietMs` | `10000` | Time an eligible assistant turn must stay unchanged before a fallback idle. |
| `idleGraceMs` | `30000` | Delay after a native idle before fallback checks for the same session. Due verifier retries can run sooner. |
| `goalMessages` | `true` | Enables user-visible announcements for verdicts, attestation faults, pauses, recovery turns, and unattested settlements (routed to structured logs and TUI toasts by default). |
| `goalMessenger` | _(none)_ | Custom `(sessionID, text)` callback for routing announcements and command receipts. |
| `sdkShape` | `"legacy"` | Session-client argument shape: `"legacy"` (`{ path, body, query }`) or `"flat"` (`{ sessionID, ... }`). |

### Environment variables

| Variable | Effect |
|:---|:---|
| `FIXATE_ON_STATE_ROOT` | Overrides the persisted state root directory when `stateRoot` is not set (see [Persistence and state root](#persistence-and-state-root)). |
| `FIXATE_ON_EVENT_LOG` | Optional OpenCode 2.x diagnostic log path (unset by default). When set to a writable file path, appends space-delimited event lines for 2.x adapter events and tool-registration failures. Contains live session and message IDs; treat as sensitive and delete after debugging. |

## Compatibility

| Area | Details |
|:---|:---|
| Runtime and OS | Bun `>=1.0.0`, OpenCode 1.x (`>=1.17.18`), and OpenCode 2.x. Tested on Linux, macOS, and Windows. The npm install of 0.2.0 was exercised on OpenCode 1.19.6 and 2.4.5; earlier versions in range were compared with host source only (plugin loaders and OpenTUI imports). |
| Package exports | `.` and `./server` load the server plugin and `./tui` loads the companion, each on both 1.x and 2.x. |
| Experimental hooks | Relies on `experimental.chat.system.transform` and related lifecycle hooks. Re-test against your exact OpenCode build and provider stack before unattended runs. |
| Read-only built-in judge | The built-in `goal-verify` subagent only uses `read`, `glob`, and `grep`. It inspects the workspace and the worker’s evidence. It can see recent session evidence for commands cited in the goal or final reply, choices selected in question dialogs, and subagent launches and returns. When a reply quotes a complete command result exactly, the judge can see where the quote matches. This channel sends no raw tool output, free-form replies or delegated prompts. The judge cannot run commands. |

For TUI host API requirements, see [`docs/tui-integration.md#host-api-requirements`](docs/tui-integration.md#host-api-requirements).

## Troubleshooting

Start by inspecting the current state, stop reason, brake usage, recorded claims, and lifecycle trail:

```sh
/goal status --full
/goal list all
/goal history --verbose
```

### Install and host issues

| Symptom | Cause | Fix |
|:---|:---|:---|
| `configured plugin path must be a directory` | OpenCode 2.x was given a plugin file path | Point `plugins[].package` at the repository directory (see [Local source](#local-source)). |
| OpenCode 1.x loads no plugins (no error) | `plugins` (plural) was used in a config read by 1.x | Use `plugin` (singular); OpenCode 2.x accepts it too. |
| OpenCode 1.x ignores permissions | `permissions` (plural) was used in a shared config | Use `permission` (singular); OpenCode 2.x accepts it too. |
| OpenCode 2.x sends `/goal ...` as plain chat | Host does not expose `command.transform` and no `command.goal` bridge is configured | Add the `command.goal` template from [`/goal` on OpenCode 2.x](#goal-on-opencode-2x). |
| OpenCode 2.x reports `Invalid V2 TUI plugin module: fixate-on` | `fixate-on` 0.1.0 is installed; its `./tui` was 1.x only | Run `opencode2 plugin update` to move to 0.2.0 or later. |
| `NpmInstallFailedError`, or an SSH passphrase prompt, at startup | A subpath such as `fixate-on/tui` was configured | Use the bare name `fixate-on` (see [TUI companion](#tui-companion)). |
| OpenCode 2.x has no `Fixate:` palette entries when connected to a remote server | The TUI's own package cache does not hold the plugin | Add `fixate-on` to `cli.json` on the TUI's machine (see [TUI companion](#tui-companion)). |
| OpenCode 1.x TUI companion does not appear | `fixate-on` is in `opencode.json` only | Add it to `tui.json` as well (see [TUI companion](#tui-companion)). |
| Dashboard state differs from `/goal status` | Server plugin and TUI companion resolved different state directories | On 1.x, set the same `stateRoot` on both entries or set `FIXATE_ON_STATE_ROOT`. On 2.x, remove any `stateRoot` from the `cli.json` entry so the companion follows the server (see [Persistence and state root](#persistence-and-state-root)). |

### When a goal does not continue

1. Check whether the pause is self-resolving. The status view explains what clears a restart, queue or background wait. Allow it to clear automatically to preserve the current budget. Goals stopped by `explicit pause`, brakes, no-progress or no-tool-call limits, prompt failures, `recovery exhausted`, or a legacy `user intervention` pause from an older version wait for user action.
2. For an exhausted context limit, start a new session or set a new goal with a higher limit. For a turn or stall limit, run `/goal resume` after addressing the cause. This preserves token usage, the objective and history.
3. Inspect OpenCode's structured logs for persistence, prompt dispatch, or verifier faults, and verify that the working directory and state root match across server and TUI entries.

**Privacy note:** Redact `state.json`, `.ledger.jsonl`, and `FIXATE_ON_EVENT_LOG` files before attaching them to public issues. They contain goal text, progress notes, local paths, and session identifiers.

## License

MIT License
