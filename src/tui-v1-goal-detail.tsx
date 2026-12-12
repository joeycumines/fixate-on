import type {TuiPluginApi, TuiDialogAlertProps} from '@opencode-ai/plugin/tui';
import {useTerminalDimensions} from '@opentui/solid';
import type {ScrollBoxRenderable} from '@opentui/core';
import {onCleanup} from 'solid-js';
import {createScrollHandlers} from './tui-dashboard-route.tsx';

/** DialogAlert has no viewport and clears the next dialog after onConfirm.
 * The host still owns the backdrop, focus restoration and Escape. */
export function GoalDetail(api: TuiPluginApi, props: TuiDialogAlertProps) {
  const dimensions = useTerminalDimensions();
  let scroll: ScrollBoxRenderable | null = null;
  const pan = createScrollHandlers(() => scroll);
  const confirm = () =>
    props.onConfirm ? props.onConfirm() : api.ui.dialog.clear();
  const unregister = api.keymap.registerLayer({
    priority: 1,
    bindings: [
      {key: 'up', cmd: pan.up},
      {key: 'down', cmd: pan.down},
      {key: 'pageup', cmd: pan.pageUp},
      {key: 'pagedown', cmd: pan.pageDown},
      {key: 'home', cmd: () => scroll?.scrollTo(0)},
      {key: 'end', cmd: () => scroll?.scrollTo(scroll.scrollHeight)},
      {key: 'return', cmd: confirm},
    ],
  });
  onCleanup(() => {
    unregister();
    scroll = null;
  });
  return (
    <box
      flexDirection="column"
      height={Math.max(1, Math.floor(dimensions().height * 0.75) - 2)}
      paddingLeft={2}
      paddingRight={2}
    >
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text attributes={1} fg={api.theme.current.text}>
          {props.title}
        </text>
        <text
          fg={api.theme.current.textMuted}
          onMouseUp={() => api.ui.dialog.clear()}
        >
          esc
        </text>
      </box>
      <scrollbox
        ref={el => {
          scroll = el;
        }}
        flexGrow={1}
        minHeight={0}
        verticalScrollbarOptions={{visible: true}}
      >
        <text fg={api.theme.current.text} wrapMode="word">
          {props.message}
        </text>
      </scrollbox>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={api.theme.current.textMuted}>
          ↑↓ scroll · PgUp/PgDn · Home/End
        </text>
        <text fg={api.theme.current.primary} onMouseUp={confirm}>
          {props.onConfirm ? 'Enter actions' : 'Enter close'}
        </text>
      </box>
    </box>
  );
}
