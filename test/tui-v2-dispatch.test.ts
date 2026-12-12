import {checkTerminalBindings} from './fixtures/tui-bindings.ts';
import {GOAL_COMMAND_DESCRIPTION} from '../src/plugin-v2-command-output.ts';
// Native command catalogs distinguish fixate-on from built-in or configured
// commands. Embedders without that capability use the goal-command tool.

import {afterEach, describe, expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// Type-only import: erased at runtime, so the test never loads @opentui/core's
// native loader (see the palette test's comment below for why that matters).
import type {RGBA as RgbaLike} from '@opentui/core';
import GoalTuiPluginV2 from '../src/tui-v2.ts';
import {createGoalState} from '../src/state-machine.ts';
import {writeStateFile} from '../src/persistence-wal.ts';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(dir => rm(dir, {recursive: true, force: true})),
  );
});
const SESSION = 'test-session-123';
const GOAL_ID = 'goal-the-keys-name';

/**
 * The goal the workspace-only test adds AFTER the companion has baselined. A distinct id,
 * because the loop's baseline deliberately silences everything it already saw — so the
 * "Goal started" toast this test waits for can only be about a goal that was NOT there at
 * baseline. Reusing GOAL_ID would assert on a goal the baseline had already absorbed.
 */
const GOAL_ID_ADDED = 'goal-added-after-baseline';

/**
 * A workspace holding ONE real goal, written by the product's own writer.
 *
 * Hand-written `state.json` is not a shape the companion reads, and this repository has
 * now been bitten by that five times — so the fixture goes through `writeStateFile`, which
 * is the only writer whose output is known to be readable by the thing under test.
 */
async function makeGoalFixture(
  condition: string,
  status: 'active' | 'budgetLimited' | 'complete' = 'active',
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tui-v2-dispatch-'));
  directories.push(dir);
  const goal = createGoalState(SESSION, condition, {
    goalId: GOAL_ID,
    maxTokens: 200_000,
    maxTurns: 25,
  });
  goal.status = status;
  await writeStateFile(
    join(dir, '.opencode', 'goals', 'sessions', SESSION, 'state.json'),
    [goal],
    [],
    [],
  );
  return dir;
}

/**
 * A workspace with NO goal state at all.
 *
 * The legitimate no-op case for a steering key: a session with nothing of its own to act
 * on. Kept beside `makeGoalFixture` so the two arms of the rule — a goal on screen, and
 * none — are built the same way and differ only in what they contain.
 */
async function makeEmptyWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tui-v2-empty-'));
  directories.push(dir);
  return dir;
}

// Opening the dashboard awaits the companion's initial disk scan.
async function openDashboard(h: ReturnType<typeof createMockContext>) {
  await h.find('fixate-on.dashboard')!.run();
  expect(h.getLastDialogRender()).toBeDefined();
}

/**
 * Add a goal to an existing workspace AFTER the companion has baselined, using the
 * product's own writer. Same discipline as `makeGoalFixture`: the file must be one the
 * companion can actually read, so it goes through `writeStateFile`.
 */
async function addGoalToWorkspace(
  workspace: string,
  condition: string,
): Promise<void> {
  const goal = createGoalState(SESSION, condition, {
    goalId: GOAL_ID_ADDED,
    maxTokens: 200_000,
    maxTurns: 25,
  });
  await writeStateFile(
    join(workspace, '.opencode', 'goals', 'sessions', SESSION, 'state.json'),
    [goal],
    [],
    [],
  );
}

/**
 * Wait for a toast whose message matches `pattern`, returning the matched message.
 *
 * The coalescer delivers on its own interval, so the toast lands some milliseconds after
 * the loop synthesizes the event. This waits on the CONDITION (a matching toast exists)
 * rather than a duration — a fixed settle would measure the machine, and a test that
 * asserts after one settle is the `theMandatoryGateWasMostlyBroken` shape.
 */
async function waitForToast(
  h: {toasts: Array<{message: string}>},
  pattern: RegExp,
  budgetMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const hit = h.toasts.find(t => pattern.test(t.message));
    if (hit) return hit.message;
    await new Promise(r => setTimeout(r, 25));
  }
  return undefined;
}

// Mock V2Context

interface SyntheticCall {
  sessionID: string;
  text: string;
  description?: string;
}

interface CommandCall {
  sessionID: string;
  command: string;
  arguments: string;
}

interface CreateCall {
  params: Record<string, unknown>;
}

interface V2Command {
  palette?: boolean;
  bind?: string;
  id: string;
  run: (input?: string, event?: unknown) => void | boolean | Promise<void>;
}

interface V2Layer {
  mode?: string;
  commands: V2Command[];
}

function createMockContext() {
  const synthetics: SyntheticCall[] = [];
  const commands: CommandCall[] = [];
  const creates: CreateCall[] = [];
  const openedTabs: string[] = [];
  const toasts: {variant?: string; title?: string; message: string}[] = [];
  const dialogs: {kind: string; title: string; value?: string}[] = [];
  let capturedCommands: V2Command[] = [];
  let capturedLayerMode: string | undefined;
  const capturedLayers: V2Layer[] = [];
  let registeredRoute: {name: string; render: () => unknown} | null = null;
  let lastDialogRender: (() => unknown) | null = null;
  const dialogOps: Array<{op: 'show' | 'set' | 'clear'; options?: unknown}> =
    [];
  let location: {directory: string; workspaceID?: string} | undefined;
  let tabsEnabled = false;
  let failNextSynthetic = false;

  let route: {type: string; sessionID?: string} = {
    type: 'session',
    sessionID: 'test-session-123',
  };

  const dialog = {
    alert: async (opts: {title: string; message: string}) => {
      dialogs.push({kind: 'alert', title: opts.title});
      return undefined;
    },
    confirm: async () => true,
    // Resolve prompts with a fixed objective so add/edit/checkpoint/sequence
    // dispatch deterministically (the palette run awaits the `.then`).
    prompt: async (opts: {title: string}) => {
      dialogs.push({kind: 'prompt', title: opts.title, value: 'fix the tests'});
      return 'fix the tests';
    },
    select: async () => undefined,
    show: (render: () => unknown) => {
      lastDialogRender = render;
      dialogOps.push({op: 'show'});
    },
    set: (options: unknown) => {
      dialogOps.push({op: 'set', options});
    },
    clear: () => {
      dialogOps.push({op: 'clear'});
    },
  };

  const ctx = {
    options: {logLevel: 'error'} as Record<string, unknown>,
    client: {
      session: {
        synthetic: async (params: {
          sessionID: string;
          text: string;
          description?: string;
        }) => {
          if (failNextSynthetic) {
            failNextSynthetic = false;
            throw new Error('synthetic failed');
          }
          synthetics.push({
            sessionID: params.sessionID,
            text: params.text,
            description: params.description,
          });
          return {};
        },
        command: async (params: {
          sessionID: string;
          command: string;
          arguments: string;
        }) => {
          commands.push({
            sessionID: params.sessionID,
            command: params.command,
            arguments: params.arguments,
          });
          return {};
        },
        create: async (params: {
          location: {directory: string; workspaceID?: string};
        }) => {
          creates.push({params: params as Record<string, unknown>});
          return {
            id:
              creates.length === 1
                ? 'created-session-abc'
                : 'created-session-' + creates.length,
          };
        },
      },
    },
    keymap: {
      layer: (make: () => V2Layer) => {
        const layer = make();
        capturedLayers.push(layer);
        if (layer.mode === 'global') {
          capturedCommands = layer.commands;
          capturedLayerMode = layer.mode;
        }
      },
    },
    ui: {
      dialog,
      toast: {
        show: (opts: {
          variant?: string;
          title?: string;
          message: string;
          duration?: number;
        }) => {
          toasts.push(opts);
        },
      },
      router: {
        register: (routeDef: {name: string; render: () => unknown}) => {
          registeredRoute = routeDef;
          return () => {
            registeredRoute = null;
          };
        },
        navigate: (dest: {type: string; sessionID?: string}) => {
          route = dest;
        },
        current: () => route,
      },
      tabs: {
        enabled: () => tabsEnabled,
        open: (sessionID: string) => {
          openedTabs.push(sessionID);
          return true;
        },
        focus: (sessionID: string) => {
          if (!openedTabs.includes(sessionID)) return false;
          route = {type: 'session', sessionID};
          return true;
        },
      },
      format: {path: (v: string) => v},
    },
    data: {
      // setup subscribes to "session.tool.success" and returns an unsub fn.
      on: () => () => {},
    },
    attention: {
      notify: async () => ({ok: true, notification: false, sound: false}),
    },
    // Live getter so tests can set the location via the handle AFTER creating ctx.
    get location() {
      return location;
    },
  };

  const stub = ctx as unknown as Parameters<typeof GoalTuiPluginV2.setup>[0];
  return {
    stub,
    dialog,
    getCommands: () => capturedCommands,
    getLayerMode: () => capturedLayerMode,
    getLayers: () => capturedLayers,
    getRoute: () => registeredRoute,
    getLastDialogRender: () => lastDialogRender,
    dialogOps,
    find: (id: string) => capturedCommands.find(c => c.id === id),
    synthetics,
    commands,
    creates,
    openedTabs,
    toasts,
    dialogs,
    setLocation: (
      loc: {directory: string; workspaceID?: string} | undefined,
    ) => {
      location = loc;
    },
    setRoute: (r: {type: string; sessionID?: string}) => {
      route = r;
    },
    setOptions: (o: Record<string, unknown>) => {
      ctx.options = o;
    },
    enableTabs: () => {
      tabsEnabled = true;
    },
    failSynthetic: () => {
      failNextSynthetic = true;
    },
  };
}

function findDispatchText(
  synths: SyntheticCall[],
  needle: string,
): string | undefined {
  return synths.find(s => s.text.includes(needle))?.text;
}

// Palette commands are fire-and-forget (`void sendGoalCommand(...)` / `.then`) —
// `await run` returns before the chained synthetic dispatch lands. Drain the
// microtask/timer queue so assertions observe the dispatched state deterministically.
// Macrotask FLUSH (0 ms), not a timing guess: yields so already-scheduled
// macrotasks run. Deliberate — do not "convert" to waitFor (there is no
// condition to await; the point is to drain the queue).
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// OpenCode 2.x filters command reachability by the active input mode: the command
// palette and other modals push their own mode, so a base-mode layer's entries
// vanish from the palette the moment it opens (upstream never shipped the
// global-mode default for plugin layers — fix commit 359c501ceb lives only on the
// fix branch). The companion must therefore declare the layer global itself.
test('the v2 keymap layer is global so palette entries survive the palette mode', async () => {
  const h = createMockContext();
  const workspace = await makeGoalFixture('a goal for the layer test');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    expect(h.getLayerMode()).toBe('global');
    const ids = h.getCommands().map(c => c.id);
    for (const id of [
      'fixate-on.dashboard',
      'fixate-on.pause',
      'fixate-on.resume',
      'fixate-on.clear',
      'fixate-on.add',
      'fixate-on.list',
      'fixate-on.history',
      'fixate-on.focus',
    ]) {
      expect(ids).toContain(id);
    }
  } finally {
    await dispose();
  }
});

test('ordinary and extended terminal input dispatch every goal action', async () => {
  const h = createMockContext();
  h.setLocation({directory: await makeGoalFixture('a keyboard goal')});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    checkTerminalBindings(
      2,
      h
        .getCommands()
        .flatMap(c => (c.palette && c.bind ? [{cmd: c.id, key: c.bind}] : [])),
    );
  } finally {
    await dispose();
  }
});

// Keyboard scrolling: the host scrollbox only reacts to the mouse wheel unless a
// keymap command drives its ref. The companion registers scroll commands bound to
// up/down/pageup/pagedown, gated on the dashboard being open, and the route wires
// its ref to them via registerScrollCommands.
test('scroll commands exist, are bound to arrow/page keys, and gate on dashboardOpen', async () => {
  const h = createMockContext();
  const workspace = await makeGoalFixture('a goal for the scroll test');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    const scrollIds = [
      'fixate-on.scroll.up',
      'fixate-on.scroll.down',
      'fixate-on.scroll.page-up',
      'fixate-on.scroll.page-down',
    ] as const;
    const binds: Record<string, string | undefined> = {};
    for (const id of scrollIds) {
      const cmd = h.find(id);
      expect(cmd, `command ${id} should exist`).toBeTruthy();
      binds[id] = (cmd as unknown as {bind?: string}).bind;
    }
    expect(binds['fixate-on.scroll.up']).toBe('up');
    expect(binds['fixate-on.scroll.down']).toBe('down');
    expect(binds['fixate-on.scroll.page-up']).toBe('pageup');
    expect(binds['fixate-on.scroll.page-down']).toBe('pagedown');
    // enabled() is a function gated on dashboardOpen; with no dashboard open it
    // must report disabled so the keys do not fire elsewhere.
    for (const id of scrollIds) {
      const cmd = h.find(id) as unknown as {
        enabled?: boolean | (() => boolean);
        run: () => void;
      };
      const enabled = cmd.enabled;
      if (typeof enabled === 'function') expect(enabled()).toBe(false);
      // run() with no dashboard open must not throw.
      expect(() => cmd.run()).not.toThrow();
    }
  } finally {
    await dispose();
  }
});

// Theme tokens: v2 hands plugins a ResolvedTheme whose colors are RGBA objects on
// v2-shaped paths (text.base/muted, background.raised.base, feedback.*, hue.accent).
// The route must pass those RGBA objects through to the renderer unchanged: the
// props accept RGBA natively, and RGBA.toString() yields "rgba(1.00, 0.00, ...)"
// floats that the renderer's hex parser rejects, falling back to magenta.
//
// The test builds its own structural RGBA-shaped double instead of importing
// @opentui/core at runtime: the package is only a transitive dependency here
// (via @opentui/solid), and its native loader double-registers environment
// variables in the test process — the exact hazard the route file documents and
// inlines ATTR_BOLD to avoid. The palette contract under test is identity
// pass-through, so a structurally identical object pins it just as well.
function fakeRgba(hex: string): RgbaLike {
  const n = Number.parseInt(hex.slice(1), 16);
  return {
    r: (n >> 16) & 0xff,
    g: (n >> 8) & 0xff,
    b: n & 0xff,
    a: 255,
    toString: () =>
      `rgba(${(n >> 16) & 0xff}, ${(n >> 8) & 0xff}, ${n & 0xff}, 1)`,
  } as unknown as RgbaLike;
}

test('the dashboard palette passes v2 RGBA tokens through, never stringified', async () => {
  const {resolveDashboardPalette} =
    await import('../src/tui-dashboard-route.tsx');
  // Real RGBA-shaped objects, as the host hands over.
  const theme = {
    text: {
      base: fakeRgba('#eeeeee'),
      muted: fakeRgba('#999999'),
      feedback: {
        success: {base: fakeRgba('#00ff00')},
        warning: {base: fakeRgba('#ffaa00')},
        error: {base: fakeRgba('#ff0000')},
        info: {base: fakeRgba('#00aaff')},
      },
    },
    background: {
      base: fakeRgba('#111111'),
      raised: {base: fakeRgba('#222222')},
    },
    border: {base: fakeRgba('#444444')},
    scrollbar: {base: fakeRgba('#555555')},
    hue: {accent: {500: fakeRgba('#7777ff')}},
  };
  const p = resolveDashboardPalette(theme as never);
  // Identity, not stringification: the exact token object must come out.
  expect(p.text).toBe(theme.text.base);
  expect(p.muted).toBe(theme.text.muted);
  expect(p.panel).toBe(theme.background.raised.base); // raised.base, not old background.panel
  expect(p.background).toBe(theme.background.base);
  expect(p.border).toBe(theme.border.base); // border token resolved and exposed
  expect(p.accent).toBe(theme.hue.accent[500]); // hue.accent[500], not text.accent.default
  expect(p.scrollbar).toBe(theme.scrollbar.base);
  expect(p.status.active).toBe(theme.text.feedback.success.base);
  expect(p.status.paused).toBe(theme.text.feedback.warning.base);
  expect(p.status.blocked).toBe(theme.text.feedback.error.base);
  expect(p.status.complete).toBe(theme.text.muted);
  // The palette must contain no stringified "rgba(...)" forms anywhere.
  const flat = [
    p.text,
    p.muted,
    p.panel,
    p.background,
    p.border,
    p.accent,
    p.scrollbar,
    ...Object.values(p.status),
  ];
  for (const c of flat) {
    if (typeof c === 'string') expect(c.startsWith('rgba(')).toBe(false);
  }
  // Missing tokens fall back to undefined (renderer default), never to a string.
  const bare = resolveDashboardPalette({} as never);
  expect(bare.text).toBeUndefined();
  expect(bare.border).toBeUndefined();
  expect(bare.status.active).toBeUndefined();
});

test('dashboard scroll handlers drive the scrollbox ref by lines and half-pages', async () => {
  const {createScrollHandlers} = await import('../src/tui-dashboard-route.tsx');
  const calls: number[] = [];
  let el: {scrollBy: (n: number) => void; viewport?: {height: number}} | null =
    null;
  const h = createScrollHandlers(() => el);
  // No element attached: must not throw.
  h.up();
  h.down();
  h.pageUp();
  h.pageDown();
  expect(calls).toEqual([]);
  el = {
    scrollBy: (n: number) => calls.push(n),
    viewport: {height: 40},
  };
  h.up();
  h.down();
  h.pageUp();
  h.pageDown();
  expect(calls).toEqual([-1, 1, -20, 20]); // page = half of viewport height 40
});

test('scroll handlers swallow a throwing scrollBy and fall back on a NaN viewport', async () => {
  const {createScrollHandlers} = await import('../src/tui-dashboard-route.tsx');
  // A detached/throwing element ref must not propagate into the keymap run.
  const throwing = {
    scrollBy: () => {
      throw new Error('element detached');
    },
    viewport: {height: 40},
  };
  const h = createScrollHandlers(() => throwing);
  expect(() => h.up()).not.toThrow();
  expect(() => h.down()).not.toThrow();
  expect(() => h.pageUp()).not.toThrow();
  expect(() => h.pageDown()).not.toThrow();

  // NaN or non-positive viewport heights page by the 10-line fallback (±5).
  const nanCalls: number[] = [];
  let el: {scrollBy: (n: number) => void; viewport?: {height: number}} = {
    scrollBy: (n: number) => nanCalls.push(n),
    viewport: {height: Number.NaN},
  };
  const hn = createScrollHandlers(() => el);
  hn.pageUp();
  hn.pageDown();
  expect(nanCalls).toEqual([-5, 5]);
  el = {scrollBy: (n: number) => nanCalls.push(n), viewport: {height: 0}};
  hn.pageUp();
  expect(nanCalls).toEqual([-5, 5, -5]);
  // No viewport at all: same fallback.
  el = {scrollBy: (n: number) => nanCalls.push(n)};
  hn.pageDown();
  expect(nanCalls).toEqual([-5, 5, -5, 5]);
});

test('scroll commands stay disabled until the dashboard route registers handlers, and never throw', async () => {
  const h = createMockContext();
  const workspace = await makeGoalFixture('a goal for the scroll-gate test');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    const scrollIds = [
      'fixate-on.scroll.up',
      'fixate-on.scroll.down',
      'fixate-on.scroll.page-up',
      'fixate-on.scroll.page-down',
    ] as const;
    const enabledOf = (id: string) => {
      const cmd = h.find(id) as unknown as {
        enabled?: () => boolean;
        run: () => void;
      };
      return cmd;
    };
    // Closed dashboard: disabled.
    for (const id of scrollIds) expect(enabledOf(id).enabled!()).toBe(false);
    // Open the dashboard (dialog path): dashboardOpen is true but no route has
    // registered scroll handlers yet, so the binds must STILL be disabled —
    // gating on dashboardOpen alone would shadow host arrow keys here.
    await h.find('fixate-on.dashboard')!.run();
    await flush();
    for (const id of scrollIds) {
      expect(enabledOf(id).enabled!()).toBe(false);
      expect(() => enabledOf(id).run()).not.toThrow();
    }
  } finally {
    await dispose();
  }
});

test('route unmount resets dashboardOpen so scroll binds disarm without an onClose', async () => {
  const {createRoot} = await import('solid-js');
  const h = createMockContext();
  const workspace = await makeGoalFixture('a goal for the unmount test');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    // Open the dialog dashboard so dashboardOpen is true.
    await h.find('fixate-on.dashboard')!.run();
    await flush();
    const route = h.getRoute();
    expect(route, 'the companion should register a plugin route').toBeTruthy();
    // Invoke the route render inside a reactive root, exactly as the host would,
    // then unmount. The headless render throws at the JSX renderer, but the
    // onCleanup registered before it still runs on dispose — that is the reset
    // under test. registerScrollCommands fires before the JSX, so the handlers
    // are armed while the route lives.
    const scrollIds = [
      'fixate-on.scroll.up',
      'fixate-on.scroll.down',
      'fixate-on.scroll.page-up',
      'fixate-on.scroll.page-down',
    ] as const;
    const enabledNow = (id: string) =>
      (h.find(id) as unknown as {enabled?: () => boolean}).enabled!();
    let threw = false;
    createRoot(disposeRoot => {
      try {
        route!.render!();
      } catch {
        threw = true;
      }
      // Route mounted: dashboardOpen && handlers set => binds armed.
      for (const id of scrollIds) expect(enabledNow(id)).toBe(true);
      disposeRoot();
    });
    expect(threw).toBe(true); // proves we reached the JSX (host renderer absent headless)
    // After unmount the scroll commands must report disabled even though no
    // onClose ever fired.
    for (const id of scrollIds) expect(enabledNow(id)).toBe(false);
  } finally {
    await dispose();
  }
});

test('DashboardRouteProps accepts a theme getter for reactive repaint', async () => {
  // Compile-time pin: the props union must accept () => HostTheme so the v2
  // companion can pass a getter and a host theme swap repaints the dashboard.
  const {DashboardRoute} = await import('../src/tui-dashboard-route.tsx');
  type Props = Parameters<typeof DashboardRoute>[0];
  const getterTheme: Props['theme'] = () => ({}) as never;
  const objectTheme: Props['theme'] = {} as never;
  // Runtime anchor so DashboardRoute is a value use, not only a type use.
  expect(typeof DashboardRoute).toBe('function');
  expect(typeof getterTheme).toBe('function');
  expect(typeof objectTheme).toBe('object');
});

test('goalCardBoxStyle gives focused card accent rounded border and unfocused card muted single border', async () => {
  const mod = (await import('../src/tui-dashboard-route.tsx')) as unknown as {
    goalCardBoxStyle?: (
      isFocused: boolean,
      palette: {
        panel: string | undefined;
        border: string | undefined;
        accent: string | undefined;
      },
    ) => {
      border: boolean;
      borderStyle: 'rounded' | 'single';
      borderColor: string | undefined;
      backgroundColor: string | undefined;
    };
  };
  expect(typeof mod.goalCardBoxStyle).toBe('function');
  const palette = {
    panel: '#1e1e1e',
    border: '#444444',
    accent: '#ffaa00',
  };
  const focused = mod.goalCardBoxStyle!(true, palette);
  const unfocused = mod.goalCardBoxStyle!(false, palette);
  expect(focused.border).toBe(true);
  expect(focused.borderStyle).toBe('rounded');
  expect(focused.borderColor).toBe('#ffaa00');
  expect(focused.backgroundColor).toBe('#1e1e1e');
  // Unfocused cards must explicitly use muted border color + single style so
  // OpenTUI never falls back to default bright white borders.
  expect(unfocused.border).toBe(true);
  expect(unfocused.borderStyle).toBe('single');
  expect(unfocused.borderColor).toBe('#444444');
  expect(unfocused.backgroundColor).toBeUndefined();
});

for (const status of ['budgetLimited', 'complete'] as const) {
  test(`2.x shows only usable controls on the ${status} card and still clears it by ID`, async () => {
    const {spyOn} = await import('bun:test');
    const routeMod = await import('../src/tui-dashboard-route.tsx');
    let props: Parameters<typeof routeMod.DashboardRoute>[0] | undefined;
    const spy = spyOn(routeMod, 'DashboardRoute').mockImplementation(p => {
      props = p;
      return null as never;
    });
    const h = createMockContext();
    h.setLocation({
      directory: await makeGoalFixture('Finished objective', status),
    });
    Object.assign(h.stub.data, {
      location: {
        command: {
          list: () => [{name: 'goal', description: GOAL_COMMAND_DESCRIPTION}],
        },
      },
    });
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await openDashboard(h);
      const {createRoot} = await import('solid-js');
      createRoot(teardown => {
        h.getRoute()!.render();
        teardown();
      });
      expect(props!.focusedGoalId()).toBe(GOAL_ID);
      expect(props!.footer).not.toContain('pause');
      expect(props!.footer).not.toContain('resume');
      expect(props!.footer).toContain('clear');
      props!.onPause();
      props!.onResume();
      props!.onSelectGoal(GOAL_ID);
      for (const verb of ['pause', 'resume', 'edit', 'checkpoint', 'focus'])
        await h.find('fixate-on.' + verb)!.run();
      expect(
        h.toasts.filter(
          t =>
            t.variant === 'warning' &&
            t.message.includes('/goal clear ' + GOAL_ID),
        ),
      ).toHaveLength(4);
      expect(
        h.toasts.some(
          t =>
            t.variant === 'warning' &&
            t.message.includes('No active goals to focus'),
        ),
      ).toBe(true);
      expect(h.synthetics).toHaveLength(0);
      expect(h.commands).toHaveLength(0);
      expect(h.dialogs).toHaveLength(0);
      await h.find('fixate-on.clear')!.run();
      expect(h.synthetics).toHaveLength(1);
      expect(h.synthetics[0].text).toContain('clear ' + GOAL_ID);
    } finally {
      spy.mockRestore();
      await dispose();
    }
  });
}

test('empty v2 dashboard omits redundant Fixate/Hydration sections alongside hydrationText', async () => {
  const {spyOn} = await import('bun:test');
  const routeMod = await import('../src/tui-dashboard-route.tsx');
  let capturedProps: Parameters<typeof routeMod.DashboardRoute>[0] | undefined;
  const spy = spyOn(routeMod, 'DashboardRoute').mockImplementation(props => {
    capturedProps = props;
    return null as never;
  });
  const h = createMockContext();
  const empty = await makeEmptyWorkspace();
  h.setLocation({directory: empty});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    await h.find('fixate-on.dashboard')!.run();
    await flush();
    const route = h.getRoute();
    expect(route).toBeTruthy();
    const {createRoot} = await import('solid-js');
    createRoot(disposeRoot => {
      route!.render!();
      disposeRoot();
    });
    expect(capturedProps).toBeDefined();
    expect(capturedProps!.snapshots()).toEqual([]);
    expect(capturedProps!.hydrationText).toContain(
      'No goals found on disk for this workspace',
    );
    expect(capturedProps!.sections()).toEqual([]);
  } finally {
    spy.mockRestore();
    await dispose();
  }
});

test('dashboard dialog registers modal scroll layer (beating session PageUp/PageDown) and sets size after show', async () => {
  const {spyOn} = await import('bun:test');
  const routeMod = await import('../src/tui-dashboard-route.tsx');
  const spy = spyOn(routeMod, 'DashboardRoute').mockImplementation(props => {
    props.registerScrollCommands?.({
      up: () => {},
      down: () => {},
      pageUp: () => {},
      pageDown: () => {},
    });
    return null as never;
  });
  const h = createMockContext();
  const workspace = await makeGoalFixture('scroll modal test');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await flush();
    await h.find('fixate-on.dashboard')!.run();
    await flush();

    // dialog.set() MUST run AFTER dialog.show(), because OpenCode 2.x
    // dialog.replace() resets size/centered on show().
    const showIdx = h.dialogOps.findIndex(o => o.op === 'show');
    const setAfterShow = h.dialogOps.findIndex(
      (o, idx) => o.op === 'set' && idx > showIdx,
    );
    expect(showIdx).toBeGreaterThanOrEqual(0);
    expect(setAfterShow).toBeGreaterThan(showIdx);
    expect(h.dialogOps[setAfterShow]?.options).toEqual({
      size: 'xlarge',
      centered: true,
    });

    // Mounting the dialog render function must register a `modal` keymap layer
    // binding up/down/pageup/pagedown so host Session's `global` pagedown
    // (which calls dialog.clear()) cannot close the dashboard on PageDown.
    const render = h.getLastDialogRender();
    expect(render).toBeTruthy();
    render!();
    const modalLayer = h.getLayers().find(l => l.mode === 'modal');
    expect(modalLayer).toBeDefined();
    const binds = modalLayer!.commands.map(
      c => (c as unknown as {bind?: string}).bind,
    );
    expect(binds).toContain('up');
    expect(binds).toContain('down');
    expect(binds).toContain('pageup');
    expect(binds).toContain('pagedown');
  } finally {
    spy.mockRestore();
    await dispose();
  }
});

test('a command catalog routes palette actions to the native goal command and displayed session', async () => {
  const h = createMockContext();
  const workspace = await makeGoalFixture(
    'controlled from a separate dashboard route',
  );
  h.setLocation({directory: workspace, workspaceID: 'wrk_one'});
  const catalogs: unknown[] = [];
  const sent: unknown[] = [];
  const name = 'objective';
  const description =
    'Set or manage the persistent thread goal [status|pause|resume|clear|list|history]';
  Object.assign(h.stub.client, {
    command: {
      async list(input: unknown) {
        catalogs.push(input);
        return {
          location: {directory: workspace},
          data: [
            {
              name: 'goal',
              description:
                'keep working until an objective is met [pause|resume|clear]',
            },
            {name, description},
          ],
        };
      },
    },
  });
  h.stub.client.session.command = async input => {
    sent.push(input);
  };
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await h.find('fixate-on.dashboard')!.run();
    h.setRoute({type: 'plugin', name: 'goal-dashboard'} as never);
    for (const [id, text] of [
      ['pause', `pause ${GOAL_ID}`],
      ['resume', `resume ${GOAL_ID}`],
      ['checkpoint', `checkpoint ${GOAL_ID} fix the tests`],
      ['edit', `edit ${GOAL_ID} fix the tests`],
      ['list', 'list'],
      ['history', 'history'],
      ['handback', 'handback'],
      ['review-payload', 'review-payload'],
      ['clear', `clear ${GOAL_ID}`],
      ['add', 'add fix the tests'],
      ['sequence', 'sequence fix the tests'],
    ]) {
      await h.find('fixate-on.' + id)!.run();
      expect(sent.splice(0)).toEqual([
        {sessionID: SESSION, name, command: name, text},
      ]);
      expect(catalogs.at(-1)).toEqual({
        location: {directory: workspace, workspace: 'wrk_one'},
      });
    }
    expect(h.synthetics).toEqual([]);
    expect(h.creates).toEqual([]);
  } finally {
    dispose();
  }
});

test('a missing, ambiguous or failed native command cannot fall through to the built-in goal or a model turn', async () => {
  const h = createMockContext();
  const directory = await makeGoalFixture('preserve me');
  h.setLocation({directory});
  const description =
    'Set or manage the persistent thread goal [status|pause|resume|clear|list|history]';
  const data = [
    {
      name: 'goal',
      description:
        'keep working until an objective is met [pause|resume|clear]',
    },
  ];
  Object.assign(h.stub.client, {
    command: {list: async () => ({location: {directory}, data})},
  });
  let calls = 0;
  h.stub.client.session.command = async () => {
    calls++;
    throw new Error('server refused');
  };
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const run = () => h.find('fixate-on.list')!.run();
    await run();
    expect(calls).toBe(0);
    expect(h.toasts.at(-1)?.variant).toBe('error');
    data.push({name: 'one', description}, {name: 'two', description});
    await run();
    expect(calls).toBe(0);
    data.pop();
    await run();
    expect(calls).toBe(1);
    expect(h.toasts.at(-1)?.message).toContain('server refused');
    expect(h.synthetics).toEqual([]);
  } finally {
    dispose();
  }
});

test('without a catalog, palette actions use the goal-command tool and avoid unknown slash commands', async () => {
  const h = createMockContext();
  // A REAL workspace holding a real goal, because the subject of this test changed when
  // landed: the keys now NAME their goal rather than sending a bare verb, so a
  // workspace with nothing in it has nothing for them to name. Seeding it through the
  // product's own writer is what keeps the fixture honest — a hand-written state.json is
  // not a shape the companion reads, which is the fixture-priming bug this repository has
  // now hit five times.
  const workspace = await makeGoalFixture('a goal the keys can name');
  h.setLocation({directory: workspace});
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const cases: Array<[string, string]> = [
      ['fixate-on.pause', 'pause'],
      ['fixate-on.resume', 'resume'],
      ['fixate-on.clear', 'clear'],
      ['fixate-on.list', 'list'],
      ['fixate-on.history', 'history'],
    ];
    for (const [id] of cases) {
      const cmd = h.find(id);
      expect(cmd, `command ${id} should exist`).toBeTruthy();
      await cmd!.run();
      await flush();
    }

    // Prompts: add/edit/checkpoint/sequence resolve via dialog.prompt.
    for (const [id, needle] of [
      ['fixate-on.add', 'add fix the tests'],
      ['fixate-on.edit', 'edit'],
      ['fixate-on.checkpoint', 'checkpoint'],
      ['fixate-on.sequence', 'sequence fix the tests'],
    ] as Array<[string, string]>) {
      const cmd = h.find(id);
      expect(cmd, `command ${id} should exist`).toBeTruthy();
      await cmd!.run();
      await flush();
      expect(
        findDispatchText(h.synthetics, needle),
        `${id} should dispatch ${needle}`,
      ).toBeTruthy();
    }

    // The core contract: the broken session.command path is NOT used.
    expect(h.commands.length).toBe(0);

    // Every dispatch targets the active session and names the goal-command tool.
    for (const s of h.synthetics) {
      expect(s.sessionID).toBe('test-session-123');
      expect(s.text).toContain('goal-command');
    }

    // Subcommand mapping is exact — and TARGETED. This assertion USED to be
    // `expect(findDispatchText(h.synthetics, "pause")).toContain("\npause\n")`, pinning
    // the bare verb that `commands.ts` resolves through the FOCUSED goal. Two tests could
    // not both be describing the shipped behaviour: one asserted the extracted rule targets
    // correctly, this one asserted the reachable key sent a bare command. The key is the
    // surface a user presses, so the key is what the rule has to reach — and the id is
    // asserted by NAME, because "contains pause" is satisfied by the bare form too.
    const pauseText = findDispatchText(h.synthetics, 'pause');
    expect(pauseText, 'the pause key dispatched nothing').toBeTruthy();
    expect(
      pauseText,
      'the pause key sent a BARE verb, which resolves through the focused goal',
    ).not.toContain('\npause\n');
    expect(
      pauseText,
      'the pause key did not name the goal it is pressing about',
    ).toContain(`\npause ${GOAL_ID}\n`);
  } finally {
    dispose();
  }
});

test('a palette action with no open session AND no location warns and does not dispatch', async () => {
  const h = createMockContext();
  // Route to home (no session), and no location — the fallback cannot create one.
  h.setRoute({type: 'home'});
  h.setLocation(undefined);
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const pause = h.find('fixate-on.pause')!;
    await pause.run();
    expect(h.synthetics.length).toBe(0);
    expect(h.commands.length).toBe(0);
    expect(h.creates.length).toBe(0);
    expect(h.toasts.some(t => t.message.includes('Open a session'))).toBe(true);
  } finally {
    dispose();
  }
});

test('a palette action on the welcome screen creates a session and dispatches there', async () => {
  const h = createMockContext();
  // Welcome/home state: no session is open yet, but there IS a current location.
  h.setRoute({type: 'home'});
  h.setLocation({directory: '/work/dir'});
  // The tile TUI supports session tabs — the new session should surface as a tab.
  h.enableTabs();
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const add = h.find('fixate-on.add')!;
    await add.run();
    await flush();
    // Prompt resolves to "fix the tests" via the mock dialog → `add fix the tests`.
    expect(h.creates.length).toBe(1);
    expect(
      (h.creates[0].params.location as {directory: string}).directory,
    ).toBe('/work/dir');

    // The synthetic dispatch must target the newly created session, not the (absent) active one.
    const s = h.synthetics[0];
    expect(s).toBeDefined();
    expect(s.sessionID).toBe('created-session-abc');
    expect(s.text).toContain('goal-command');
    expect(s.text).toContain('\nadd fix the tests\n');

    // The new session is surfaced in the TUI via a tab.
    expect(h.openedTabs).toContain('created-session-abc');

    // No warning — this is a successful dispatch, not a no-op.
    expect(h.toasts.some(t => t.message.includes('Open a session'))).toBe(
      false,
    );
  } finally {
    dispose();
  }
});

test('a palette action creates a session even when tabs are unsupported', async () => {
  const h = createMockContext();
  h.setRoute({type: 'home'});
  h.setLocation({directory: '/work/dir'});
  // tabs stay disabled (the returned handle only enables them on demand)
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await h.find('fixate-on.add')!.run();
    await flush();
    expect(h.creates.length).toBe(1);
    expect(h.stub.ui.router.current().sessionID).toBe('created-session-abc');
    expect(h.synthetics[0].sessionID).toBe('created-session-abc');
    expect(h.openedTabs.length).toBe(0);
    expect(h.toasts.some(t => t.message.includes('Open a session'))).toBe(
      false,
    );
  } finally {
    dispose();
  }
});

test('a failed Home navigation leaves the created session empty', async () => {
  const h = createMockContext();
  h.setRoute({type: 'home'});
  h.setLocation({directory: await makeGoalFixture('Other session')});
  h.stub.ui.router.navigate = () => {
    throw new Error('navigation failed');
  };
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await h.find('fixate-on.sequence')!.run();
    expect(h.creates).toHaveLength(1);
    expect(h.synthetics).toHaveLength(0);
    expect(h.commands).toHaveLength(0);
    expect(
      h.toasts.some(
        t => t.variant === 'error' && t.message.includes('navigation failed'),
      ),
    ).toBe(true);
  } finally {
    dispose();
  }
});

test('focus with no active goals warns instead of dispatching an empty command', async () => {
  const h = createMockContext();
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const focus = h.find('fixate-on.focus')!;
    await focus.run();
    expect(h.synthetics.length).toBe(0);
    expect(h.toasts.some(t => t.message.includes('No active goals'))).toBe(
      true,
    );
  } finally {
    dispose();
  }
});

test('returning to Home releases the previous session and its goals', async () => {
  const h = createMockContext();
  h.setRoute({type: 'home'});
  const directory = await makeGoalFixture('Other session goal');
  h.setLocation({directory, workspaceID: 'wrk_one'});
  h.enableTabs();
  Object.assign(h.stub.ui, {
    model: {
      current: () => ({
        providerID: 'local',
        modelID: 'runner',
        variant: 'none',
      }),
    },
  });
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    await h.find('fixate-on.add')!.run();
    expect(h.stub.ui.router.current().sessionID).toBe('created-session-abc');
    h.setRoute({type: 'home'});
    const promptCount = h.dialogs.length;
    for (const verb of [
      'pause',
      'resume',
      'clear',
      'edit',
      'checkpoint',
      'history',
      'list',
      'handback',
      'review-payload',
    ]) {
      await h.find('fixate-on.' + verb)!.run();
    }
    expect(h.dialogs.length).toBe(promptCount);
    expect(h.creates).toHaveLength(1);
    expect(h.synthetics).toHaveLength(1);
    expect(h.commands).toHaveLength(0);
    expect(h.toasts.some(t => t.message.includes('Open a session'))).toBe(true);
    await h.find('fixate-on.sequence')!.run();
    expect(h.creates).toHaveLength(2);
    expect(h.synthetics[1].sessionID).toBe('created-session-2');
    expect(h.synthetics[1].text).toContain('sequence fix the tests');
    expect(h.openedTabs).toEqual(['created-session-abc', 'created-session-2']);
    for (const create of h.creates)
      expect(create.params).toMatchObject({
        location: {directory, workspaceID: 'wrk_one'},
        model: {providerID: 'local', id: 'runner', variant: 'none'},
      });
  } finally {
    dispose();
  }
});

test('only simultaneous Home starts share a creation, and failure is never silently retried', async () => {
  const h = createMockContext();
  h.setRoute({type: 'home'});
  h.setLocation({directory: await makeGoalFixture('Unrelated')});
  h.enableTabs();
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    const add = h.find('fixate-on.add')!;
    await Promise.all([add.run(), add.run()]);
    expect(h.creates).toHaveLength(1);
    expect(h.synthetics.map(s => s.sessionID)).toEqual([
      'created-session-abc',
      'created-session-abc',
    ]);
    h.setRoute({type: 'home'});
    h.failSynthetic();
    await add.run();
    expect(h.creates).toHaveLength(2);
    expect(h.synthetics).toHaveLength(2);
    expect(
      h.toasts.some(
        t => t.variant === 'error' && t.message.includes('Command failed'),
      ),
    ).toBe(true);
    h.setRoute({type: 'home'});
    await add.run();
    expect(h.creates).toHaveLength(3);
    expect(h.synthetics.at(-1)?.sessionID).toBe('created-session-3');
  } finally {
    dispose();
  }
});

// THE CONTROL, and the half of the rule "the keys now send an id" cannot establish on its
// own: with nothing of THIS session's on screen, the action must steer NOTHING rather than
// fall back to the focused goal. A gate that only shows the targeting works shows half
// the contract — the interesting half is that guessing was removed rather than decorated.
//
// Driven through the real keymap layer, because the whole of this phase's defect was that
// the rule was correct and sat beside the reachable surface rather than inside it: a test
// on `dashboardGoalActions` alone stays green while every key a user can press is bare.
describe('a key with no goal of this session steers nothing', () => {
  test('pause, resume and clear dispatch NOTHING rather than the focused goal', async () => {
    const h = createMockContext();
    // A real session, an EMPTY workspace: the exact shape that produced the shipped bug,
    // where a bare verb resolved through `session.getMachine` and hit whatever was
    // focused regardless of what was on screen.
    const workspace = await makeGoalFixture('placeholder').then(async dir => {
      const {rm} = await import('node:fs/promises');
      await rm(join(dir, '.opencode'), {recursive: true, force: true});
      return dir;
    });
    h.setLocation({directory: workspace});
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await flush();
      expect(
        h.synthetics.length,
        'the fixture dispatched something before any key was pressed',
      ).toBe(0);

      for (const id of [
        'fixate-on.pause',
        'fixate-on.resume',
        'fixate-on.clear',
      ]) {
        await h.find(id)!.run();
        await flush();
      }

      expect(
        h.synthetics,
        'a key with no goal of this session on screen dispatched a command — it guessed a target',
      ).toEqual([]);
    } finally {
      await dispose();
    }
  }, 30_000);

  test("the footer's key hint is HIDDEN when there is no goal to press a key about", async () => {
    // The footer already reasoned as though the keys were safe: it hides `p pause | r
    // resume | c clear` when `resolveFocusedGoalId` is null, on the grounds that a key
    // which is shown and does nothing is worse than one absent. That reasoning was FALSE
    // for as long as the keys were bare — the hint was hidden and the key still fired on
    // the focused goal — so the hiding is now asserted in both directions rather than
    // assumed, and the text is asserted through the EXTRACTED function because the footer
    // itself only reaches a user through the host's terminal renderer.
    const {dashboardFooterText} = await import('../src/tui-views.ts');
    const render = (target: string | null): string =>
      dashboardFooterText(
        target ? {status: 'active'} : null,
        'ctrl+shift+g d',
        'ctrl+shift+g p',
        'ctrl+shift+g r',
        'ctrl+shift+g c',
        'esc',
      );

    expect(
      render(null),
      'the key hint is advertised with no goal of this session to act on',
    ).not.toContain('pause');
    // …and the navigation is still offered, because the dashboard itself is still openable.
    expect(
      render(null),
      'the footer lost its navigation along with the key hint',
    ).toContain('dashboard');

    expect(
      render(GOAL_ID),
      'the key hint is hidden even though there IS a goal to act on',
    ).toContain('pause');
  });
});

// THE ROUTE. The closing gate found that the fix reached the DIALOG and missed
// the ROUTE, because the keys resolved their session with `activeSessionID` — which is
// null for as long as a PLUGIN route is current — while the rows, the focus pointer and the
// footer all resolved it with the dashboard-aware expression. Reproduced through this
// mock's own route setter:
//
// route = session → fixate-on.pause → "pause goal-on-screen" ✅
// route = plugin "goal-dashboard" → fixate-on.pause → "pause" ❌ bare
//
// So on the surface where the footer was advertising `p pause | r resume | c clear` for a
// goal it had just resolved, the key sent a bare verb into a freshly created session.
//
// The existing suites never reached this because `router.register` THROWS in both of them
// (`tui-v2-live-dashboard.test.ts:142` says so in a comment), so the whole route render had
// no unit coverage at all and the comment deferred it to "E2E campaigns". This drives the
// keymap under the route directly — the keys are live wherever the companion is, which is
// the entire point of the defect.
describe('a key pressed while the DASHBOARD ROUTE is current', () => {
  const onRoute = (h: ReturnType<typeof createMockContext>): void => {
    h.setRoute({type: 'plugin', name: 'goal-dashboard'} as never);
  };

  test('pause, resume and clear name the goal the dashboard is showing', async () => {
    const h = createMockContext();
    const workspace = await makeGoalFixture('a goal on the dashboard');
    h.setLocation({directory: workspace});
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      // The dashboard is open, so the companion is showing this goal and the footer is
      // advertising the three keys for it.
      await h.find('fixate-on.dashboard')!.run();
      await flush();
      onRoute(h);

      for (const verb of ['pause', 'resume', 'clear']) {
        await h.find(`fixate-on.${verb}`)!.run();
        await flush();
        const text = findDispatchText(h.synthetics, verb);
        expect(
          text,
          `the ${verb} key dispatched nothing on the route`,
        ).toBeTruthy();
        expect(
          text,
          `the ${verb} key sent a BARE verb on the dashboard route — it resolved a session ` +
            '(which is null while a plugin route is current) and dispatched into a new one',
        ).not.toContain(`\n${verb}\n`);
        expect(
          text,
          `the ${verb} key did not name the goal the dashboard is showing`,
        ).toContain(`\n${verb} ${GOAL_ID}\n`);
      }
    } finally {
      await dispose();
    }
  }, 30_000);

  test('no requests are sent for blank goal prompts', async () => {
    const h = createMockContext();
    h.setLocation({directory: await makeGoalFixture('Stationary card')});
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await h.find('fixate-on.dashboard')!.run();
      await flush();
      onRoute(h);
      const prompts: string[] = [];
      h.dialog.prompt = async ({title}) => {
        prompts.push(title);
        return '   \t ';
      };
      for (const verb of ['edit', 'checkpoint', 'sequence', 'add'])
        await h.find('fixate-on.' + verb)!.run();
      await flush();
      expect(prompts).toHaveLength(4);
      expect(h.commands).toHaveLength(0);
      expect(h.synthetics).toHaveLength(0);
      expect(h.creates).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  test('edit and checkpoint name it too, rather than opening a prompt into a new session', async () => {
    const h = createMockContext();
    const workspace = await makeGoalFixture('a goal to edit from the route');
    h.setLocation({directory: workspace});
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await h.find('fixate-on.dashboard')!.run();
      await flush();
      onRoute(h);

      await h.find('fixate-on.edit')!.run();
      await flush();
      const editText = findDispatchText(h.synthetics, 'edit');
      expect(
        editText,
        'the edit key dispatched nothing on the route',
      ).toBeTruthy();
      expect(
        editText,
        'the edit key sent a bare verb on the dashboard route',
      ).toContain(`edit ${GOAL_ID} fix the tests`);

      await h.find('fixate-on.checkpoint')!.run();
      await flush();
      const checkpointText = findDispatchText(h.synthetics, 'checkpoint');
      expect(checkpointText).toContain(`checkpoint ${GOAL_ID} fix the tests`);
    } finally {
      await dispose();
    }
  }, 30_000);

  test('CONTROL: with NO goal on screen the keys still steer nothing, on the route too', async () => {
    // The other half, and the half 'the keys now send an id' cannot establish alone. A
    // gate that only shows the targeting works shows half the contract.
    const h = createMockContext();
    const workspace = await makeEmptyWorkspace();
    h.setLocation({directory: workspace});
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await flush();
      await h.find('fixate-on.dashboard')!.run();
      await flush();
      onRoute(h);

      for (const verb of ['pause', 'resume', 'clear']) {
        await h.find(`fixate-on.${verb}`)!.run();
        await flush();
      }
      expect(
        h.synthetics,
        'a key with no goal of this session on screen dispatched a command — it guessed a target',
      ).toEqual([]);
    } finally {
      await dispose();
    }
  }, 30_000);
});

// The configured workspace wins over the host's reported one

describe('v2 companion reads the configured workspaceDirectory', () => {
  /**
   * THE DEFECT THIS GATES, measured on a real from-source host (2026-10-13). The disk
   * refresh loop is the ONLY channel that produces curated lifecycle toasts on v2 — there
   * is no server->TUI publish, so `onEvent` from that loop is the whole toast pipeline. The
   * loop resolved its workspace from `context.location.directory`, which on a from-source
   * host (`bun run dev`) is the HOST SOURCE CHECKOUT, not the workspace the user opened:
   * measured `startDiskLoop: dir=/Users/.../opencode-2/packages/cli` against a campaign
   * workspace at `/Users/.../e2e-harness/work`. The loop polled a tree holding no goals, so
   * no create/transition event was ever synthesized and NO curated lifecycle toast could
   * ever fire — while the dashboard (hydrated separately) kept working, which is exactly
   * the silent split this assertion exists to catch.
   *
   * The v2 SERVER plugin was fixed for the same hazard by reading a `workspaceDirectory`
   * option (a7e1954); the TUI companion never received it because its `cli.json` entry was
   * a bare string with no options. Both halves are gated here: the option must be read, and
   * it must outrank the host's location — for the LOOP, whose directory is otherwise
   * invisible from outside. (Gating hydration alone would not do: a second, eager hydrate
   * path honors the option independently, so a loop that ignored it would still pass.)
   *
   * The loop's only observable output is `context.ui.toast.show`, so that is the seam: a
   * goal added AFTER the loop baselined must produce a "Goal started" toast. A loop
   * polling the host's empty tree emits nothing, so the two cannot both satisfy this.
   */
  test("the disk loop polls the configured workspace, not the host's location", async () => {
    const h = createMockContext();
    const configured = await makeGoalFixture(
      'a goal only the configured workspace holds',
    );
    const reported = await makeEmptyWorkspace();
    h.setLocation({directory: reported});
    h.setOptions({logLevel: 'error', workspaceDirectory: configured});

    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await openDashboard(h);
      await addGoalToWorkspace(
        configured,
        'a goal added after the loop baselined',
      );
      // The loop polls on a 1s interval; wait on the CONDITION (the toast appeared), not a
      // duration — the discipline `theMandatoryGateWasMostlyBroken` records.
      const toast = await waitForToast(h, /Goal started/, 6000);
      expect(
        toast,
        "the disk loop emitted no 'Goal started' toast for the configured workspace",
      ).toBeTruthy();
    } finally {
      await dispose();
    }
  }, 30_000);

  test('CONTROL: with no workspaceDirectory the host location still drives the loop', async () => {
    // The other arm, and the one that keeps the fix from being an unconditional override.
    // A host that reports its location and supplies no override must keep working — this is
    // the v1-parity path, and it is what a loop that ignored `context.location` outright
    // would fail. Both arms are gated, so neither can drift alone.
    const h = createMockContext();
    const workspace = await makeGoalFixture(
      'a goal the host location alone can find',
    );
    h.setLocation({directory: workspace});
    h.setOptions({logLevel: 'error'});

    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await openDashboard(h);
      await addGoalToWorkspace(
        workspace,
        'a goal added after the loop baselined',
      );
      const toast = await waitForToast(h, /Goal started/, 6000);
      expect(
        toast,
        'with no override the host location stopped driving the disk loop',
      ).toBeTruthy();
    } finally {
      await dispose();
    }
  }, 30_000);
});

for (const current of ['objective', null]) {
  test(`a terminal shortcut uses only the matching workspace command (${current ?? 'unavailable'})`, async () => {
    const h = createMockContext();
    const directory = await makeGoalFixture('Finished', 'budgetLimited');
    h.setLocation({directory, workspaceID: 'wrk_current'});
    const lookups: unknown[] = [];
    Object.assign(h.stub.data, {
      location: {
        command: {
          list: (location: unknown) => {
            lookups.push(location);
            return [
              {name: 'goal', description: 'Built-in'},
              ...(current
                ? [{name: current, description: GOAL_COMMAND_DESCRIPTION}]
                : []),
            ];
          },
        },
      },
    });
    const dispose = await GoalTuiPluginV2.setup(h.stub);
    try {
      await h.find('fixate-on.resume')!.run();
      const hint = h.toasts.find(
        t => t.variant === 'warning' && t.message.includes('goal has ended'),
      )?.message;
      expect(hint).not.toContain('/goal');
      expect(hint).toContain(current ? '/objective clear ' + GOAL_ID : 'Clear');
      expect(lookups).toContainEqual({directory, workspaceID: 'wrk_current'});
      expect(h.commands).toHaveLength(0);
      expect(h.synthetics).toHaveLength(0);
    } finally {
      await dispose();
    }
  });
}

test('the full dashboard page scrolls and exits to Home without opening a modal first', async () => {
  const {createRoot} = await import('solid-js');
  const routeMod = await import('../src/tui-dashboard-route.tsx');
  const {spyOn} = await import('bun:test');
  const actions: string[] = [];
  const spy = spyOn(routeMod, 'DashboardRoute').mockImplementation(props => {
    props.registerScrollCommands?.({
      up: () => actions.push('up'),
      down: () => actions.push('down'),
      pageUp: () => actions.push('pgup'),
      pageDown: () => actions.push('pgdn'),
    });
    return null as never;
  });
  const h = createMockContext();
  h.setLocation({directory: await makeEmptyWorkspace()});
  h.setRoute({type: 'plugin', name: 'goal-dashboard'} as never);
  const dispose = await GoalTuiPluginV2.setup(h.stub);
  try {
    createRoot(unmount => {
      try {
        h.getRoute()!.render();
        const down = h.find('fixate-on.scroll.down') as V2Command & {
          enabled: () => boolean;
        };
        expect(down.enabled()).toBe(true);
        down.run();
        expect(actions).toEqual(['down']);
        const close = h
          .getLayers()
          .flatMap(layer => layer.commands)
          .find(cmd => cmd.bind === 'escape');
        expect(close).toBeDefined();
        close!.run();
        expect(h.stub.ui.router.current().type).toBe('home');
      } finally {
        unmount();
      }
    });
  } finally {
    spy.mockRestore();
    dispose();
  }
});
