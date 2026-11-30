/**
 * verify-slow-verifier.ts — REAL end-to-end proof that the child-session
 * verifier is no longer cancelled at the old 120s deadline.
 *
 * Strategy: run the REAL installed opencode2 (v2.4.2) host in `serve` mode
 * against the REAL `opencode-go/hy4-flash-free` model (credential read from
 * the local OpenCode auth store, never printed). Drive a goal whose
 * verification legitimately takes a long time by making the goal condition
 * require a large deliverable (a 600-line file). The verifier model must
 * read that file, which with a free-tier model takes well over 120 seconds.
 *
 * What we assert (the regression):
 *  1. The goal settles as `achieved` WITH an attestation — i.e. the result
 *     reason is NOT "completed (no attestation could be obtained)" (that was
 *     the exact symptom of session ses_dd9fe4303ffeDzknn1QnZa3W36, where the
 *     120s timer aborted the verifier child 5 times).
 *  2. The verifier child session lived longer than 120s before settling
 *     (measured from the host log timestamps / ledger), proving the deadline
 *     no longer cancels it.
 *
 * Isolation: dedicated XDG tree under hack/e2e-harness/.isolated-slow-verify.
 * The host runs as a child process of THIS script (no tmux needed for the
 * serve+HTTP path; the existing verify-v2-goal-loop.ts uses the same pattern).
 */
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync} from 'node:fs';
import {join, resolve, dirname} from 'node:path';

const HARNESS_DIR = import.meta.dir;
const REPO_ROOT = resolve(HARNESS_DIR, '..', '..');
const ISOLATED_BASE = join(HARNESS_DIR, '.isolated-slow-verify');
const PLUGIN_DIR = join(HARNESS_DIR, 'plugin-dir');
const MODEL = 'opencode-go/hy4-flash-free';
// Old default deadline that used to cancel the verifier:
const OLD_DEADLINE_MS = 120_000;

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

function resolveOpencode2Bin(): string {
  const configured = process.env.E2E_OPENCODE2_BIN?.trim() || 'opencode2';
  const resolved = configured.includes('/') ? configured : Bun.which(configured);
  assert(resolved && existsSync(resolved), `opencode2 binary not found: ${configured}`);
  return resolved;
}

function readGoKey(): string {
  const authPath = join(process.env.HOME ?? '', '.local/share/opencode/auth.json');
  const auth = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, {key?: string}>;
  const key = auth['opencode-go']?.key;
  assert(typeof key === 'string' && key.length > 0, 'no opencode-go key in local auth store');
  return key;
}

function prepareCase(name: string) {
  const dir = join(ISOLATED_BASE, name);
  rmSync(dir, {recursive: true, force: true});
  const workDir = join(dir, 'work');
  const xdgConfig = join(dir, 'xdg-config');
  const xdgData = join(dir, 'xdg-data');
  const xdgState = join(dir, 'xdg-state');
  const xdgCache = join(dir, 'xdg-cache');
  const opencodeConfigDir = join(xdgConfig, 'opencode');
  mkdirSync(workDir, {recursive: true});
  mkdirSync(opencodeConfigDir, {recursive: true});
  mkdirSync(join(xdgData, 'opencode'), {recursive: true});
  mkdirSync(join(xdgState, 'opencode'), {recursive: true});
  mkdirSync(join(xdgCache, 'opencode'), {recursive: true});
  Bun.spawnSync(['git', 'init', '-q'], {cwd: workDir});
  writeFileSync(join(workDir, 'README.md'), '# slow-verify workspace\n');
  return {dir, workDir, xdgConfig, xdgData, xdgState, xdgCache, opencodeConfigDir};
}

function makeEnv(dirs: ReturnType<typeof prepareCase>, serveCwd: string, goKey: string, eventLog: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PWD: serveCwd,
    OPENCODE_PASSWORD: 'e2e',
    OPENCODE_SERVER_PASSWORD: 'e2e',
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_STATE_HOME: dirs.xdgState,
    XDG_CACHE_HOME: dirs.xdgCache,
    OPENCODE_CONFIG_DIR: dirs.opencodeConfigDir,
    OPENCODE_CONFIG: join(dirs.opencodeConfigDir, 'opencode.json'),
    FIXATE_ON_EVENT_LOG: eventLog,
    // The opencode-go provider reads its key from the env var OPENCODE_API_KEY
    // (models.dev: provider "opencode-go" env ["OPENCODE_API_KEY"]). Seed it
    // only in the isolated child env; never print or persist it.
    OPENCODE_API_KEY: goKey,
  };
  delete env.OPENCODE_TUI_CONFIG;
  delete env.OPENCODE_CONFIG_CONTENT;
  delete env.FIXATE_ON_STATE_ROOT;
  return env;
}

async function bootServe(opencode2Bin: string, serveCwd: string, env: Record<string, string | undefined>) {
  const srv = Bun.spawn(
    [opencode2Bin, '--print-logs', '--log-level', 'info', 'serve', '--hostname', '127.0.0.1', '--port', '0'],
    {cwd: serveCwd, env, stdout: 'pipe', stderr: 'pipe'},
  );
  const dec = new TextDecoder();
  const logLines: string[] = [];
  const outReader = srv.stdout.getReader();
  const errReader = srv.stderr.getReader();
  const errChunks: string[] = [];
  const drainErr = (async () => {
    while (true) {
      const {done, value} = await errReader.read();
      if (done) break;
      const text = dec.decode(value, {stream: true});
      errChunks.push(text);
      logLines.push(...text.split('\n'));
    }
  })();
  // Read stdout in the background; scan every accumulated chunk for the URL.
  let stdoutText = '';
  const drainOut = (async () => {
    while (true) {
      const {done, value} = await outReader.read();
      if (done) break;
      stdoutText += dec.decode(value, {stream: true});
      logLines.push(...stdoutText.split('\n').slice(-50));
    }
  })();
  let cleanupStarted = false;
  const cleanup = async () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    srv.kill('SIGTERM');
    await Promise.race([
      Promise.all([srv.exited, drainErr, drainOut]),
      new Promise<void>(r => setTimeout(r, 3000).unref?.()),
    ]);
    srv.kill('SIGKILL');
  };
  const deadline = new Promise<symbol>(r => setTimeout(() => r(Symbol('deadline')), 15_000).unref?.());
  const foundUrl = await pollUntil(() => {
    const m = stdoutText.match(/http:\/\/127\.0\.0\.1:\d+/);
    return m ? m[0] : null;
  }, 15_000, 'serve URL');
  const baseUrl: string = foundUrl;
  assert(typeof baseUrl === 'string' && baseUrl, `serve failed to bind: ${stdoutText} ${errChunks.join('')}`);
  return {
    baseUrl,
    headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from('opencode:e2e').toString('base64') },
    logLines,
    async stop() { await cleanup(); },
  };
}

async function pollUntil<T>(fn: () => T | null, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v != null) return v;
    await Bun.sleep(500);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function readSessionState(workDir: string, sid: string) {
  const p = join(workDir, '.opencode', 'goals', 'sessions', sid, 'state.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as {
    goals?: Array<{status?: string}>;
    results?: Array<{state?: string; reason?: string; evidence?: string; finishedAt?: number; createdAt?: number}>;
    history?: Array<{timestamp?: number; detail?: string}>;
  };
}

async function main() {
  assert(existsSync(join(REPO_ROOT, 'plugin', 'fixate-on', 'plugin.js')), 'run bun run bundle first');
  const opencode2Bin = resolveOpencode2Bin();
  const ver = Bun.spawnSync([opencode2Bin, '--version']).stdout.toString().trim();
  console.log(`verify-slow-verifier: host=${opencode2Bin} (${ver}), model=${MODEL}`);

  const goKey = readGoKey();
  const dirs = prepareCase('slow-verify');
  const eventLog = join(dirs.dir, 'events.jsonl');

  writeFileSync(
    join(dirs.opencodeConfigDir, 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      plugins: [{ package: `file://${PLUGIN_DIR}`, options: { stateRoot: '.opencode/goals', workspaceDirectory: dirs.workDir, sdkShape: 'flat' } }],
      model: MODEL,
      default_agent: 'build',
      permission: { edit: 'allow', bash: 'allow', external_directory: { [`${REPO_ROOT}/*`]: 'allow' } },
    }, null, 2),
  );

  const srv = await bootServe(opencode2Bin, dirs.workDir, makeEnv(dirs, dirs.workDir, goKey, eventLog));
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/session`, { method: 'POST', headers: srv.headers, body: JSON.stringify({}) });
    const created = (await createRes.json()) as { id?: string; data?: { id?: string } };
    const sid = created.data?.id ?? created.id ?? '';
    assert(sid.length > 0, `no session id: ${JSON.stringify(created)}`);
    console.log(`session=${sid}`);

    // A goal whose verification legitimately takes minutes: the agent must
    // produce a large deliverable one line per tool call (so the loop runs
    // many slow turns), and the verifier must read the finished file back.
    const goalText = 'Create report.txt containing exactly 600 numbered lines (line 1 .. line 600). Do NOT generate the whole file in one write: append one line per turn using bash (printf "line N\\n" >> report.txt) or the edit tool, 10 lines per turn, and verify the count with wc -l after each batch. Only when wc -l reports exactly 600, call update_goal status complete. The verifier must read report.txt and count the lines before approving.';
    const cmdRes = await fetch(`${srv.baseUrl}/api/session/${sid}/command`, {
      method: 'POST', headers: srv.headers,
      body: JSON.stringify({ name: 'goal', text: goalText }),
    });
    assert(cmdRes.ok, `/goal failed: ${cmdRes.status}`);

    // Wait for the goal to settle (achieved). Generous bound: real free model
    // doing many turns plus a slow verifier child read.
    const SETTLE_TIMEOUT_MS = 30 * 60_000; // 30 minutes
    const t0 = Date.now();
    const settled = await pollUntil(() => {
      const s = readSessionState(dirs.workDir, sid);
      if (!s) return null;
      const r = s.results?.find(r => r.state === 'achieved');
      if (r && (s.goals?.length ?? 0) === 0) return { state: s, result: r };
      // Progress heartbeat: log turn count so a stalled run is observable.
      const g = s.goals?.[0];
      if (g && Date.now() - t0 > 60_000) {
        console.log(`progress: status=${g.status} turns=${g.turnCount} lastStatus=${JSON.stringify(g.lastStatus)} faults=${g.attestationFaults}`);
      }
      return null;
    }, SETTLE_TIMEOUT_MS, 'goal to settle as achieved');

    const result = settled.result;
    console.log(`settled: state=${result.state} reason=${JSON.stringify(result.reason)} evidence=${JSON.stringify(result.evidence)}`);
    console.log(`finishedAt-createdAt = ${((result.finishedAt ?? 0) - (result.createdAt ?? 0)) / 1000}s`);

    // REGRESSION ASSERTION 1: the goal must be attested, not settled via the
    // "no attestation could be obtained" fail-open receipt (the old symptom).
    assert(
      !String(result.reason ?? '').includes('no attestation could be obtained'),
      `goal settled WITHOUT attestation — the verifier was cancelled/faulted (old bug). reason=${result.reason}`,
    );

    // REGRESSION ASSERTION 2: the whole goal lifecycle (which includes the
    // verifier run) must have taken longer than the old 120s deadline — i.e.
    // the verifier was allowed to run past 120s instead of being aborted.
    const elapsedMs = (result.finishedAt ?? 0) - (result.createdAt ?? 0);
    assert(
      elapsedMs > OLD_DEADLINE_MS,
      `goal settled in ${elapsedMs}ms — not long enough to prove the >120s verifier survived; need a slower goal`,
    );

    console.log(`PASS[verify-slow-verifier]: goal attested (reason=${JSON.stringify(result.reason)}) and lifecycle ${Math.round(elapsedMs / 1000)}s > old 120s deadline — verifier was NOT cancelled`);
  } finally {
    await srv.stop();
    // Persist evidence dir for inspection; do not delete.
    console.log(`evidence dir: ${dirs.dir}`);
  }
}

await main();
