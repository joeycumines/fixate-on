import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RGBA} from '@opentui/core';
import {testRender} from '@opentui/solid';
import {createSignal} from 'solid-js';
import type {JSX} from 'solid-js';
import type {HostTheme} from '../../src/tui-dashboard-route.tsx';
import {createGoalState} from '../../src/state-machine.ts';
import {wireV2Events} from '../../src/tui-v2-events.ts';
import {createStateRootResolver} from '../../src/tui-v2-state-root.ts';
import {waitFor} from '../wait-for.ts';
import {
  createTuiStateStore,
  serializeGoalForTui,
  type GoalTuiSnapshot,
} from '../../src/tui-state.ts';

const {DashboardRoute} = (await import(
  process.argv[2]
)) as typeof import('../../src/tui-dashboard-route.tsx');
const {showGoalCommandReceipt} = (await import(
  process.argv[3]
)) as typeof import('../../src/tui-v2-receipt-dialog.tsx');
const red = RGBA.fromHex('#ff0000');
const green = RGBA.fromHex('#00ff00');
const [color, setColor] = createSignal(red);
const theme = (): HostTheme => ({
  text: {base: color()},
  background: {
    base: RGBA.fromHex('#000000'),
    raised: {base: RGBA.fromHex('#111111')},
  },
  border: {base: RGBA.fromHex('#555555')},
  scrollbar: {base: RGBA.fromHex('#777777')},
  hue: {accent: {500: color()}},
});
const [commandName, setCommandName] = createSignal('objective');
const [detail, setDetail] = createSignal('BEFORE-UPDATE');
const [snapshots, setSnapshots] = createSignal<GoalTuiSnapshot[]>([]);
const dashboard = await testRender(
  () =>
    DashboardRoute({
      snapshots,
      commandName,
      focusedGoalId: () => null,
      activeSessionID: () => 'render-session',
      sections: () => [{key: 'state', title: 'Live state', text: detail()}],
      onSelectGoal: () => {},
      onPause: () => {},
      onResume: () => {},
      onClear: () => {},
      onFocus: () => {},
      onClose: () => {},
      theme,
      footer: 'Footer',
    }),
  {width: 80, height: 24},
);
try {
  await dashboard.flush();
  assert.ok(dashboard.captureCharFrame().includes('BEFORE-UPDATE'));
  const titleColor = () =>
    dashboard
      .captureSpans()
      .lines.flatMap(line => line.spans)
      .find(span => span.text.includes('Fixate'))
      ?.fg.toString();
  assert.equal(titleColor(), red.toString());
  setColor(green);
  setDetail('AFTER-UPDATE');
  setSnapshots([
    serializeGoalForTui(createGoalState('render-session', 'RENDERED-GOAL')),
  ]);
  await dashboard.flush();
  const updated = dashboard.captureCharFrame();
  assert.ok(updated.includes('AFTER-UPDATE'), updated);
  assert.ok(updated.includes('RENDERED-GOAL'), updated);
  assert.equal(titleColor(), green.toString());
  const ended = serializeGoalForTui(
    createGoalState('render-session', 'Finished'),
  );
  setSnapshots([{...ended, status: 'budgetLimited', goalId: 'done'}]);
  await dashboard.flush();
  assert.ok(dashboard.captureCharFrame().includes('/objective clear done'));
  setCommandName('task');
  await dashboard.flush();
  assert.ok(dashboard.captureCharFrame().includes('/task clear done'));
  setSnapshots([]);
  await dashboard.flush();
  assert.ok(!dashboard.captureCharFrame().includes('RENDERED-GOAL'));
} finally {
  dashboard.renderer.destroy();
}

type ReceiptContext = Parameters<typeof showGoalCommandReceipt>[0];
type ReceiptLayer = ReturnType<
  Parameters<ReceiptContext['keymap']['layer']>[0]
>;
let render!: () => unknown;
let close: (() => void) | undefined;
let layer!: ReceiptLayer;
const dialogCalls: string[] = [];
const receiptContext: ReceiptContext = {
  get theme() {
    return theme();
  },
  keymap: {
    layer: factory => {
      layer = factory();
    },
  },
  ui: {
    dialog: {
      show: (input, onClose) => {
        close?.();
        render = input;
        close = onClose;
        dialogCalls.push('show');
      },
      set: () => {
        dialogCalls.push('set');
      },
      clear: () => {
        dialogCalls.push('clear');
        close?.();
        close = undefined;
      },
    },
  },
};
const closeFirstReceipt = showGoalCommandReceipt(
  receiptContext,
  Array.from(
    {length: 80},
    (_, i) => `RECEIPT-LINE-${String(i + 1).padStart(3, '0')}`,
  ).join('\n'),
);
assert.deepEqual(dialogCalls, ['show', 'set']);
const receipt = await testRender(() => render() as JSX.Element, {
  width: 80,
  height: 24,
});
try {
  await receipt.flush();
  assert.ok(receipt.captureCharFrame().includes('RECEIPT-LINE-001'));
  const receiptTitleColor = () =>
    receipt
      .captureSpans()
      .lines.flatMap(line => line.spans)
      .find(span => span.text.includes('Fixate'))
      ?.fg.toString();
  assert.equal(receiptTitleColor(), green.toString());
  setColor(red);
  await receipt.flush();
  assert.equal(receiptTitleColor(), red.toString());
  assert.equal(layer.mode, 'modal');
  assert.equal(layer.enabled(), true);
  const press = async (bind: string) => {
    const command = layer.commands.find(entry => entry.bind === bind);
    assert.ok(command);
    if (layer.enabled()) command.run();
    await receipt.flush();
  };
  await press('pagedown');
  assert.ok(!receipt.captureCharFrame().includes('RECEIPT-LINE-001'));
  await press('end');
  assert.ok(receipt.captureCharFrame().includes('RECEIPT-LINE-080'));
  receipt.resize(50, 12);
  await receipt.flush();
  await press('end');
  const resized = receipt.captureCharFrame();
  assert.ok(resized.includes('RECEIPT-LINE-080'), resized);
  assert.ok(resized.includes('close'), resized);
  await press('return');
  assert.equal(layer.enabled(), false);
} finally {
  receipt.renderer.destroy();
}

// Host show() replaces the prior dialog. Its closer must be inert after close
// or replacement, while a currently owned receipt must close on plugin unload.
const firstLayer = layer;
const closeReopenedReceipt = showGoalCommandReceipt(receiptContext, 'Reopened');
const reopened = await testRender(() => render() as JSX.Element, {
  width: 80,
  height: 24,
});
try {
  await reopened.flush();
  assert.ok(reopened.captureCharFrame().includes('Reopened'));
  assert.equal(firstLayer.enabled(), false);
  assert.equal(layer.enabled(), true);
  const beforeOldDisposal = dialogCalls.length;
  closeFirstReceipt();
  assert.equal(dialogCalls.length, beforeOldDisposal);
  assert.equal(layer.enabled(), true);
  receiptContext.ui.dialog.show(() => undefined);
  assert.equal(layer.enabled(), false);
  const beforeForeignDisposal = dialogCalls.length;
  closeReopenedReceipt();
  assert.equal(dialogCalls.length, beforeForeignDisposal);
} finally {
  reopened.renderer.destroy();
}
const closeOnUnload = showGoalCommandReceipt(receiptContext, 'Unload');
const beforeUnload = dialogCalls.length;
closeOnUnload();
closeOnUnload();
assert.deepEqual(dialogCalls.slice(beforeUnload), ['clear']);
const {GoalDetail} = (await import(
  process.argv[4]
)) as typeof import('../../src/tui-v1-goal-detail.tsx');
const {useRenderer} = await import('@opentui/solid');
const {createDefaultOpenTuiKeymap} = await import('@opentui/keymap/opentui');
const [firstLine, setFirstLine] = createSignal('First checkpoint');
const history = Array.from(
  {length: 73},
  (_, i) => 'History line ' + (i + 1),
).join('\n');
let opened = 0;
const detailView = await testRender(
  () => {
    const keymap = createDefaultOpenTuiKeymap(useRenderer());
    return GoalDetail(
      {
        keymap,
        theme: {current: {primary: green, text: green, textMuted: red}},
      } as unknown as Parameters<typeof GoalDetail>[0],
      {
        title: 'Selected goal',
        get message() {
          return firstLine() + '\n' + history;
        },
        onConfirm: () => {
          opened++;
        },
      },
    );
  },
  {width: 78, height: 24, kittyKeyboard: false},
);
try {
  const press = async (data: string) => {
    detailView.renderer.stdin.emit('data', Buffer.from(data));
    await detailView.flush();
  };
  const visible = (part: string) => {
    const frame = detailView.captureCharFrame();
    assert.ok(frame.includes(part), frame);
  };
  await detailView.flush();
  visible('First checkpoint');
  setFirstLine('Second checkpoint');
  await detailView.flush();
  visible('Second checkpoint');
  await press('\x1b[6~');
  assert.ok(!detailView.captureCharFrame().includes('Second checkpoint'));
  await press('\x1b[5~');
  visible('Second checkpoint');
  detailView.resize(60, 16);
  await detailView.flush();
  await press('\x1b[F');
  visible('History line 73');
  visible('Enter actions');
  await press('\x1b[H');
  visible('Second checkpoint');
  await press('\r');
  assert.equal(opened, 1);
} finally {
  detailView.renderer.destroy();
}
// Like the host's location.current getter, this signal can go blank while
// the workspace syncs. No server reconnect or command accompanies /cd.
const parent = await mkdtemp(join(tmpdir(), 'fixate-workspace-'));
const a = join(parent, 'A');
const b = join(parent, 'B');
const [directory, changeDirectory] = createSignal<string | undefined>(a);
const store = createTuiStateStore();
const toasts: string[] = [];
const save = async (dir: string, title: string) => {
  const goal = createGoalState('ses_work', title);
  await Bun.write(
    join(dir, 'state/sessions/ses_work/state.json'),
    JSON.stringify({goals: [goal]}),
  );
};
await save(a, 'First workspace');
await save(b, 'Second workspace');
const events = wireV2Events({
  context: {
    get location() {
      return directory() ? {directory: directory()} : undefined;
    },
    data: {on: () => () => {}},
    ui: {toast: {show: toast => toasts.push(toast.message)}},
    attention: {notify: async () => {}},
  },
  store,
  stateRoots: createStateRootResolver({explicit: 'state', client: {}}),
  resolveWorkspaceDir: async () => directory() ?? a,
  disarmWatchdogs: () => {},
  log: () => {},
});
const titles = () => store.getAllSnapshots().map(s => s.condition);
try {
  await events.refresh();
  assert.deepEqual(titles(), ['First workspace']);
  changeDirectory(undefined);
  assert.deepEqual(titles(), []);
  await events.refresh();
  assert.deepEqual(titles(), []);
  changeDirectory(b);
  await waitFor(
    () => titles()[0] === 'Second workspace',
    'live Home workspace',
  );
  assert.deepEqual(titles(), ['Second workspace']);
  changeDirectory(a);
  await waitFor(() => titles()[0] === 'First workspace', 'original workspace');
  assert.deepEqual(titles(), ['First workspace']);
  assert.deepEqual(toasts, []);

  // A 1.x session can move independently of the TUI instance path. Keep
  // the same dialog open across the move, including a rapid return.
  const {GoalTuiPlugin} = (await import(
    process.argv[5]
  )) as typeof import('../../src/tui-v1.ts');
  let open!: () => void;
  let dispose!: () => void;
  const v1Toasts: string[] = [];
  let rows = (): string[] => [];
  let close: (() => void) | undefined;
  await GoalTuiPlugin(
    {
      route: {current: {name: 'session', params: {sessionID: 'ses_work'}}},
      state: {
        path: {directory: a},
        session: {get: () => ({id: 'ses_work', directory: directory()})},
      },
      keymap: {
        registerLayer(layer: {commands: {name: string; run(): void}[]}) {
          open = layer.commands.find(
            cmd => cmd.name === 'fixate-on.dashboard',
          )!.run;
          return () => {};
        },
      },
      lifecycle: {onDispose: (fn: () => void) => (dispose = fn)},
      ui: {
        toast: (toast: {message: string}) => v1Toasts.push(toast.message),
        dialog: {
          replace(render: () => void, onClose?: () => void) {
            close?.();
            close = onClose;
            render();
          },
          setSize() {},
          clear: () => close?.(),
        },
        DialogAlert: () => (rows = () => []),
        DialogSelect: (props: {options: {title: string}[]}) => {
          rows = () => props.options.map(row => row.title);
        },
      },
    } as unknown as Parameters<typeof GoalTuiPlugin>[0],
    {stateRoot: 'state', logLevel: 'error'},
    {} as Parameters<typeof GoalTuiPlugin>[2],
  );
  try {
    open();
    assert.match(rows().join(), /First workspace/);
    changeDirectory(b);
    assert.deepEqual(rows(), []);
    await waitFor(() => rows().length > 0, '1.x Warp dashboard');
    assert.match(rows().join(), /Second workspace/);
    changeDirectory(a);
    changeDirectory(b);
    changeDirectory(a);
    await waitFor(() => rows().length > 0, '1.x original workspace');
    assert.equal(rows().length, 1);
    assert.match(rows().join(), /First workspace/);
    assert.deepEqual(v1Toasts, []);
  } finally {
    dispose();
  }
} finally {
  events.dispose();
  await rm(parent, {recursive: true, force: true});
}
console.log('compiled TUI rendering checks passed');
