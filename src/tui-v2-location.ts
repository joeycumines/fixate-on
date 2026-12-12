/** The 2.x event stream spans every worktree served by this process. */
export interface TuiLocation {
  directory?: string;
  workspaceID?: string;
}

export interface TuiLocationContext {
  location?: TuiLocation;
  data: {session?: {get(id: string): {location?: TuiLocation} | undefined}};
}

export function matchesWorkspace(
  context: TuiLocationContext,
  sessionID: string,
  envelope: TuiLocation | undefined,
  directory = context.location?.directory,
): boolean {
  // Location is optional on both kinds of envelope. Older hosts can still
  // identify the owner through the session cache or omit both.
  const owner = envelope?.directory
    ? envelope
    : context.data.session?.get(sessionID)?.location;
  if (!owner?.directory || !directory) return true;
  if (directory !== owner.directory) return false;
  const local = context.location;
  return (
    local?.directory !== directory ||
    !local.workspaceID ||
    !owner.workspaceID ||
    local.workspaceID === owner.workspaceID
  );
}
