/**
 * TUI companion bundle entry for both host generations.
 *
 * The default export carries the 1.x entrypoint (`tui`) and the 2.x entrypoint
 * (`setup`). Each host reads its own key and ignores the other, which lets one
 * `exports["./tui"]` target serve both: OpenCode 2.x offers no way to select a
 * different subpath, and auto-loads `./tui` for every server plugin that
 * exports it. `server` must never appear here; the 1.x loader rejects a module
 * that exports both `server` and `tui`.
 *
 * No host SDK may be imported at runtime: neither host provides the other's
 * packages, and a failed static import would disable the companion on both.
 */

import {GoalTuiPlugin} from './tui-v1.ts';
import {GoalTuiPluginV2} from './tui-v2.ts';

const entry = {
  id: 'fixate-on-tui',
  tui: GoalTuiPlugin,
  setup: GoalTuiPluginV2.setup,
};

export default entry;

export {GoalTuiPlugin, GoalTuiPluginV2};
export type {GoalTuiPluginOptions} from './tui-v1.ts';
export type {
  GoalTuiSnapshot,
  GoalTuiEvent,
  GoalTuiEventKind,
  TuiStateStore,
  GoalBroadcaster,
  GoalTuiPublishFn,
} from './tui-state.ts';
export {
  createTuiStateStore,
  createGoalBroadcaster,
  serializeGoalForTui,
  parseTuiSyncEvent,
  GOAL_TUI_EVENT_TITLE,
} from './tui-state.ts';
