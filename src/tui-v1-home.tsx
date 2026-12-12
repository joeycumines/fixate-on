import type {TuiPluginApi, TuiPromptRef} from '@opencode-ai/plugin/tui';
import {createSignal, Show} from 'solid-js';
import {GOAL_COMMAND_TEMPLATE_PREFIX} from './native-agent-config.ts';

interface Submission {
  input: string;
  submitted: boolean;
  finish: (error?: Error) => void;
}

// Both 1.x hosts keep /warp on the individual composer. A second Prompt
// shares /move, agent and model, but would silently lose that workspace.
function submitWorkspaceCommand(api: TuiPluginApi, input: string): void {
  const editor = api.renderer.currentFocusedEditor;
  const traits = editor?.traits as
    | {
        owner?: string;
        role?: string;
        status?: string;
        capture?: readonly string[];
      }
    | undefined;
  if (
    !editor ||
    traits?.owner !== 'opencode' ||
    traits.role !== 'prompt' ||
    traits.status ||
    traits.capture?.includes('submit') ||
    editor.plainText !== ''
  )
    throw new Error(
      'Use an empty Home prompt in normal mode to start in the selected workspace. Your draft was left untouched.',
    );
  editor.insertText(input);
  if (
    editor.plainText !== input ||
    !api.keymap.dispatchCommand('prompt.submit').ok
  )
    throw new Error(
      'Check the command and workspace in the Home prompt before submitting.',
    );
}

/**
 * Only the native Home composer can read the selected agent, model, variant
 * and destination on 1.x. Mount it for the confirmed command without taking
 * over the user's composer or appending to an existing draft.
 */
export function registerHomeSubmit(api: TuiPluginApi) {
  if (!api.slots?.register || !api.ui.Prompt) return;
  const [pending, setPending] = createSignal<Submission>();
  let current: Promise<void> | undefined;
  let disposed = false;

  api.slots.register({
    slots: {
      home_bottom() {
        return (
          <Show when={pending()} keyed>
            {(request: Submission) =>
              api.ui.Prompt({
                visible: false,
                ref: ref => {
                  if (!ref || request.submitted) return;
                  // Allow the host textarea and its autocomplete to finish mounting.
                  queueMicrotask(() => submit(request, ref));
                },
                onSubmit: () => request.finish(),
              })
            }
          </Show>
        );
      },
    },
  });

  function submit(request: Submission, ref: TuiPromptRef) {
    if (disposed || pending() !== request || request.submitted) return;
    try {
      if (api.route.current.name !== 'home')
        throw new Error('The open session changed. Start the goal again.');
      request.submitted = true;
      ref.set({input: request.input, parts: []});
      ref.submit();
    } catch (error) {
      request.finish(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async function send(name: string, command: string) {
    const config = api.state.config.command?.[name];
    const {data} = await api.client.command.list({}, {throwOnError: true});
    if (disposed) return;
    if (api.route.current.name !== 'home')
      throw new Error('The open session changed. Start the goal again.');
    // Unknown slash commands become plain text in the host prompt.
    if (
      !api.state.ready ||
      /\s/.test(name) ||
      !data?.some(
        entry =>
          entry.name === name &&
          entry.template === config?.template &&
          entry.template.startsWith(
            GOAL_COMMAND_TEMPLATE_PREFIX + ' $ARGUMENTS\n',
          ),
      )
    )
      throw new Error(
        'The Fixate command is unavailable. Check the server command configuration.',
      );
    const input = '/' + name + ' ' + command;
    const workspaces =
      process.env.OPENCODE_EXPERIMENTAL_WORKSPACES ??
      process.env.OPENCODE_EXPERIMENTAL;
    if (/^(1|true)$/i.test(workspaces ?? ''))
      return submitWorkspaceCommand(api, input);
    await new Promise<void>((resolve, reject) => {
      const request: Submission = {
        submitted: false,
        input,
        finish(error) {
          if (pending() !== request) return;
          clearTimeout(timer);
          setPending(undefined);
          if (error) reject(error);
          else resolve();
        },
      };
      // onSubmit confirms dispatch, not a server receipt. The server also
      // handles a cold composer cache via chat.message.
      // A missing callback must never trigger an automatic second submission.
      const timer = setTimeout(
        () =>
          request.finish(
            new Error(
              'OpenCode did not confirm the Home submission. Check your sessions before trying again.',
            ),
          ),
        30000,
      );
      setPending(request);
    });
  }

  return {
    start(name: string, command: string) {
      if (disposed) return;
      if (current) throw new Error('A Home submission is already in progress.');
      current = send(name, command).finally(() => {
        current = undefined;
      });
      return current;
    },
    dispose() {
      disposed = true;
      pending()?.finish();
    },
  };
}
