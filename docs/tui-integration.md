# TUI companion

Reference for the `fixate-on` TUI companion: keyboard shortcuts, passive command receipts on OpenCode 2.x, state sync, and host API requirements. For installation and slash commands, see [README.md](../README.md#tui-companion) and the [command reference](../README.md#goal-command-reference).

## Keyboard shortcuts

Press `ctrl+y`, release it, then press the action key. Press `esc` to cancel a pending chord.

| Chord | Action | Equivalent command |
|---|---|---|
| `ctrl+y` `d` | Show dashboard | Dashboard in the palette |
| `ctrl+y` `p` | Pause goal | `/goal pause` |
| `ctrl+y` `r` | Resume goal | `/goal resume` |
| `ctrl+y` `c` | Clear the selected goal | `/goal clear <goalId>` |
| `ctrl+y` `e` | Edit objective | `/goal edit` |
| `ctrl+y` `k` | Save checkpoint | `/goal checkpoint` |
| `ctrl+y` `f` | Focus a goal (2.x) | `/goal focus` |
| `ctrl+y` `a` | Add a goal (2.x) | `/goal add` |
| `ctrl+y` `h` | Handback deliverables (2.x) | `/goal handback` |

Terminals with extended keyboard reporting can also use `ctrl+shift+g` as the prefix. Other terminals send the same byte as `ctrl+g`, which OpenCode uses to jump to the first message. Use the command palette (`ctrl+p`, then filter on `fixate:`) or `/goal` slash commands on any terminal.

Dialogs keep the session where you opened them. If your session has no goals, the dashboard can show goals from other sessions for reference. Open the owning session to control one. Use `/goal list` to find IDs for commands that target a single goal.

On OpenCode 1.x, use the arrows or type to filter the list. A dot marks the focused goal. Press Enter for details, then Enter again for actions. In details, use the arrow keys, Page Up, Page Down, Home, End, or the mouse wheel. Escape returns to the conversation.

With experimental workspaces enabled on 1.x, Add Goal and Start Sequence use the visible Home prompt to keep your `/warp` selection. Leave that prompt empty and exit shell mode before using either action. The dashboard follows the open session’s directory unless you pin the companion’s `directory` option.

On OpenCode 2.x, while the goal dashboard is open, a modal keymap layer handles `up`/`down` (line scroll) and `pageup`/`pagedown` (half-page scroll) alongside the global `fixate-on.scroll.*` fallback bindings. Both stay inactive when the dashboard is closed so host arrow and page keys are unaffected.

## Passive command receipts on 2.x

On OpenCode 1.x the companion identifies the registered command in the server configuration, including a custom `commandName`. If the main template is missing or ambiguous, the companion reports the conflict before dispatch. On OpenCode 2.x the palette and shortcuts look up the plugin's native command for the session workspace. This also works with a custom `commandName`. If the catalog cannot distinguish it from a built-in or configured command, the companion shows an error. Hosts without a command catalog use the `goal-command` tool through a model turn.

Native reporting, command receipts and notices leave the model inbox untouched. Commands that start work can also send a kickoff prompt. The server registers the `fixate-on-output` RPC domain and publishes receipts on `rpc.fixate-on-output.output` with `{id, sessionID, text, kind, timestamp}` (`kind` is `command` or `notice`).

For the currently open session, command receipts open in a scrollable dialog (`up`/`down`, `pageup`/`pagedown`, `home`/`end`, or mouse wheel to scroll; `escape` or `enter` to close). Notices and receipts for other sessions in the workspace appear as session-scoped toasts. Long toasts show a preview. The full latest receipt remains available over RPC.

The companion queries the latest receipt at startup and after `server.connected`, using monotonic server timestamps so delayed replays cannot overwrite a newer live receipt and repeated receipt IDs are ignored after display.

A headless client can consume `rpc.fixate-on-output.output` from the event stream or request the latest receipt directly:

```http
POST /api/rpc/fixate-on-output/latest?location[directory]=/absolute/workspace
Content-Type: application/json

{"input":{"sessionID":"ses_example"}}
```

The `location[directory]` query selects the workspace plugin instance (without it, the host uses the server process directory). The response is `{"output": <receipt or null>}`. This channel is an in-memory display buffer per server process, not a persisted transcript. Hosts without passive RPC can supply `goalMessenger`; when neither channel exists, the command returns an explicit delivery error containing the completed command output.

## State sync and notifications

On OpenCode 2.x, live goal metadata arrives over the server's buffering `tuiTransport` alongside a serialized disk reader for persisted state. The server also exposes the `fixate-on-state` RPC (`root` method and `changed` event) so the companion discovers the server's resolved `stateRoot` automatically and rebinds when configuration changes. An explicit `stateRoot` in `cli.json` overrides the server. Without a server answer, the companion falls back to `FIXATE_ON_STATE_ROOT`, then `<cwd>/.opencode/goals`.

Smoke-test the pairing from a session running the server plugin:

```sh
/goal status
/goal list all
```

On OpenCode 1.x, `client.tui.publish` renders every published envelope directly on screen, so the server never sends data envelopes on that channel. The 1.x companion reads persisted session state on a serialized disk refresh loop, so both `opencode.json` and `tui.json` must resolve the same `stateRoot`.

Both companions filter notifications at working boundaries so ongoing turns and token ticks stay quiet:

| Moment | Announced |
|---|---|
| Goal created or cleared | Yes |
| Started working (resume, sequence promotion, resume after brake) | Yes |
| Stopped working (pause, stall, deferral, error, brake, complete, blocked) | Yes |
| Automatic waits during recovery, sequence queueing or background work | No |
| Ongoing continuations of an already active goal | No |
| Token and turn accounting updates | No |

The disk refresh loop reads archived settlement results alongside live goals, so settled goals announce `Goal complete:` rather than a generic removal, and cleared goals include the objective text. Toasts are coalesced per session so activity in one session does not silence another. After initial load, the companion emits at most one summary toast for goals waiting on user action (including legacy `user intervention` pauses from older plugin versions, which require `/goal resume`).

Usage-only token updates stay in memory until the next semantic transition rather than writing disk state on every token tick, so file-sourced dashboard gauges update on lifecycle transitions and poll intervals. Concurrent live store updates always take precedence over in-flight disk reads, and unreadable session files retain their prior snapshots until the next clean read.

## Host API requirements

- OpenCode `>=1.17.18 <3` (`engines.opencode`).
- The package exports one `./tui` entry (`{id, tui, setup}`) serving both host generations without importing host SDKs at runtime.
- `@opencode-ai/plugin`, `@opentui/solid`, and `solid-js` are optional peers; hosts supply Solid and OpenTUI singletons at runtime so reactive updates stay live.
- Optional `ui.toast` and `ui.dialog` APIs render notifications and dialogs; without them, state tracking continues silently.
- On OpenCode 2.x, local plugin paths must point at a directory rather than a file, and the companion registers its palette keymap layer with `mode: "global"` so `Fixate:` commands remain reachable while the command palette is open.
