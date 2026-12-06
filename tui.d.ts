/**
 * Type declarations for the TUI companion entrypoint (`fixate-on/tui`).
 *
 * The default export serves both host generations: OpenCode 1.x calls `tui`,
 * OpenCode 2.x calls `setup`. Configure it by package name, never by subpath:
 *
 * - 1.x: `"plugin": ["fixate-on"]` in `tui.json`
 * - 2.x: loaded automatically with the server plugin; `cli.json` is optional
 */

/** The v2 TUI plugin context supplied by the OpenCode host. */
export type GoalTuiPluginV2Context = unknown;

/** The v2 TUI plugin module's setup function. */
export type GoalTuiPluginV2Setup = (
  context: GoalTuiPluginV2Context,
) => Promise<void | (() => void)>;

/** Named v2 plugin export consumed by integrations. */
export declare const GoalTuiPluginV2: {
  id: 'fixate-on-tui';
  setup: GoalTuiPluginV2Setup;
};

/**
 * Options for the TUI companion plugin. All fields are optional — the TUI
 * works with zero configuration.
 */
export interface GoalTuiPluginOptions {
  /**
   * Log verbosity for the TUI companion. `"error"` logs only failures;
   * `"info"` logs initialization and event subscription; `"debug"` logs every
   * applied event. @default "info"
   */
  logLevel?: 'error' | 'info' | 'debug';

  /**
   * Workspace directory to scan for persisted goal state. Defaults to the
   * process working directory.
   */
  directory?: string;

  /**
   * Where goal state lives, relative to the workspace or absolute. On 1.x, set
   * it to match the server plugin's `stateRoot`. On 2.x the companion asks the
   * server plugin instead, and a value here overrides that answer.
   */
  stateRoot?: string;
}

/**
 * The 1.x TUI companion function. Called by the OpenCode 1.x TUI plugin loader
 * when `fixate-on` is registered in `tui.json`. Subscribes to host events,
 * feeds them into the shared TuiStateStore, and exposes the store for view
 * components and keymap handlers.
 */
export declare function GoalTuiPlugin(
  api: unknown,
  options?: GoalTuiPluginOptions,
  meta?: unknown,
): Promise<void>;

/**
 * Default export consumed by both TUI plugin loaders. Each host reads its own
 * entrypoint and ignores the other.
 */
declare const goalTuiPluginModule: {
  id: 'fixate-on-tui';
  /** OpenCode 1.x entrypoint. */
  tui: typeof GoalTuiPlugin;
  /** OpenCode 2.x entrypoint. */
  setup: GoalTuiPluginV2Setup;
};

export default goalTuiPluginModule;
