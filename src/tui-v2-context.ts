import type {GoalOutputTuiContext} from './tui-v2-command-output.ts';
import type {StateRootRpcClient} from './tui-v2-state-root.ts';

export interface CommandEntry {
  name: string;
  description?: string;
}

interface V2KeymapCommand {
  id?: string;
  title?: string;
  description?: string;
  group?: string;
  enabled?: boolean | (() => boolean);
  bind?: false | string;
  palette?: true;
  slash?: {name: string; aliases?: string[]; arguments?: true};
  run: (input?: string, event?: unknown) => void | false | Promise<void>;
}

export interface V2Context {
  readonly options: Readonly<Record<string, unknown>>;
  /**
   * Current workspace location (`host.location.current`).
   * Used as a fallback to auto-create a session if a palette goal action is triggered
   * when no session is active (e.g., from the welcome screen).
   */
  readonly location?: {directory: string; workspaceID?: string};
  readonly client: {
    rpc?: GoalOutputTuiContext['client']['rpc'] & StateRootRpcClient['rpc'];
    command?: {
      list(params?: {
        location?: {directory: string; workspace?: string};
      }): Promise<{
        data: ReadonlyArray<CommandEntry>;
      }>;
    };
    session: {
      synthetic(params: {
        sessionID: string;
        text: string;
        description?: string;
        delivery?: string;
        resume?: boolean;
      }): Promise<unknown>;
      command(params: {
        sessionID: string;
        command: string;
        name: string;
        text: string;
      }): Promise<unknown>;
      create(params: {
        id?: string;
        title?: string;
        agent?: string;
        model?: unknown;
        location: {directory: string; workspaceID?: string};
      }): Promise<unknown>;
    };
  };
  readonly keymap: {
    readonly mode?: {current(): string};
    shortcuts?(id: string): readonly string[];
    layer(
      input: () => {
        mode?: string;
        enabled?: boolean | (() => boolean);
        priority?: number;
        commands?: ReadonlyArray<V2KeymapCommand>;
        bindings?: ReadonlyArray<{key: string; cmd: string}>;
      },
    ): void;
  };
  readonly theme?: unknown;
  readonly ui: {
    readonly dialog: {
      show(render: () => unknown, onClose?: () => void): void;
      set(options: {size?: string; centered?: boolean}): void;
      clear(): void;
      alert(opts: {title: string; message: string}): Promise<void>;
      confirm(opts: {
        title: string;
        message: string;
        label?: {confirm?: string; cancel?: string};
      }): Promise<boolean | undefined>;
      prompt(opts: {
        title: string;
        description?: string;
        placeholder?: string;
        value?: string;
      }): Promise<string | undefined>;
      select<V>(opts: {
        title: string;
        placeholder?: string;
        options: ReadonlyArray<{
          title: string;
          value: V;
          description?: string;
          category?: string;
          disabled?: boolean;
        }>;
        current?: V;
      }): Promise<V | undefined>;
    };
    readonly toast: {
      show(opts: {
        title?: string;
        message: string;
        variant?: string;
        duration?: number;
      }): void;
    };
    readonly router: {
      register(page: {
        name: string;
        render: (input: {data?: Record<string, unknown>}) => unknown;
      }): () => void;
      navigate(
        dest:
          | {
              type: string;
              id?: string;
              name?: string;
              data?: Record<string, unknown>;
            }
          | {type: 'home'}
          | {
              type: 'session';
              sessionID: string;
            },
      ): void;
      current(): {type: string; sessionID?: string; name?: string};
    };
    readonly model?: {
      current():
        {providerID: string; modelID: string; variant?: string} | undefined;
    };
    readonly tabs?: {
      enabled(): boolean;
      open(sessionID: string): boolean;
      focus?(sessionID: string): boolean;
    };
    readonly format: {path(value: string): string};
  };
  readonly data: {
    location?: {
      command: {
        list(location?: {
          directory: string;
          workspaceID?: string;
        }): readonly CommandEntry[] | undefined;
      };
    };
    session?: GoalOutputTuiContext['data']['session'];
    on(type: string, handler: (event: unknown) => void): () => void;
  };
  readonly attention: {
    notify(opts: {
      title?: string;
      message: string;
      notification?: boolean | {when?: string};
      sound?: boolean | {name?: string; volume?: number; when?: string};
    }): Promise<{
      ok: boolean;
      notification: boolean;
      sound: boolean;
      skipped?: string;
    }>;
  };
}
