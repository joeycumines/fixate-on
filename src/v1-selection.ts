import {isInternalAgent} from './agent-resolve.ts';

/** OpenCode 1.x saves model.id but expects modelID and a top-level variant
 * on prompts. Omitting the variant can reset the session to its default. */
export function v1SessionSelection(sessionID: string, info: unknown) {
  const session = info as {
    id?: unknown;
    agent?: unknown;
    model?: {providerID?: unknown; id?: unknown; variant?: unknown};
  } | null;
  if (session?.id !== sessionID) return {};
  const {agent, model} = session;
  const {providerID, id, variant} = model ?? {};
  return {
    ...(typeof agent === 'string' && agent.trim() && !isInternalAgent(agent)
      ? {agent}
      : {}),
    ...(typeof providerID === 'string' &&
    providerID.trim() &&
    typeof id === 'string' &&
    id.trim()
      ? {
          model: {providerID, modelID: id},
          ...(typeof variant === 'string' &&
          variant.trim() &&
          variant !== 'default'
            ? {variant}
            : {}),
        }
      : {}),
  };
}
