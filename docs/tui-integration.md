# TUI companion

Reference for the `fixate-on` TUI companion: keyboard shortcuts, passive command receipts on OpenCode 2.x, state sync, and host API requirements. For installation and slash commands, see [README.md](../README.md#tui-companion) and the [command reference](../README.md#goal-command-reference).

## Keyboard shortcuts

The companion registers chord bindings under the `ctrl+shift+g` prefix so single keystrokes stay out of the prompt input:

| Chord | Action | Equivalent command |
|---|---|---|
| `ctrl+shift+g` `d` | Show dashboard | `/goal list` |
| `ctrl+shift+g` `p` | Pause goal | `/goal pause` |
| `ctrl+shift+g` `r` | Resume goal | `/goal resume` |
| `ctrl+shift+g` `c` | Clear goal | `/goal clear` |
| `ctrl+shift+g` `e` | Edit objective | `/goal edit` |
| `ctrl+shift+g` `k` | Save checkpoint | `/goal checkpoint` |

Some terminals deliver `ctrl+shift+g` as `0x07` so chords do not fire. Use the command palette (`ctrl+p`, then filter on `fixate:`) or `/goal` slash commands on any terminal.

On OpenCode 2.x, while the goal dashboard is open, a modal keymap layer handles `up`/`down` (line scroll) and `pageup`/`pagedown` (half-page scroll) alongside the global `fixate-on.scroll.*` fallback bindings. Both stay inactive when the dashboard is closed so host arrow and page keys are unaffected.

## Passive command receipts on 2.x

On OpenCode 2.x, native `/goal` commands and notices never call `session.prompt` or `session.synthetic`. Instead, the server registers the `fixate-on-output` RPC domain and publishes receipts on `rpc.fixate-on-output.output` with `{id, sessionID, text, kind, timestamp}` (`kind` is `command` or `notice`).

For the currently open session, command receipts open in a scrollable dialog (`up`/`down`, `pageup`/`pagedown`, `home`/`end`, or mouse wheel to scroll; `escape` or `enter` to close). Notices and receipts for other sessions render as session-scoped toasts.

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
| Internal recovery pause while restoring persisted state on load | No |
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
