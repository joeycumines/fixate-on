/**
 * Verifies the PACKED package on real hosts, installed the way users install it.
 *
 *   bun run bundle && bun hack/verify-npm-direct.ts [v1|v2|local ...]
 *
 * A local directory never exercises the host's npm cache (`node_modules`), its
 * entrypoint resolution, or its runtime-module bridge, so it cannot stand in for
 * an install. This packs the tarball, serves it from a throwaway registry on
 * 127.0.0.1 (other packages proxy to npmjs.org), and drives each host's TUI in a
 * private tmux server under an isolated HOME.
 *
 * No model may run. A host ships with free models enabled, so a stray keystroke
 * is a prompt an agent executes with the developer's own privileges. Providers
 * other than this script are disabled, every permission is denied, all non-loopback egress goes to a
 * closed proxy port, a model request is counted as a failure, and nothing is submitted unless the composer holds exactly
 * the intended text.
 *
 * OPENCODE1_BIN / OPENCODE2_BIN select the host binaries.
 */
import {createHash} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = join(import.meta.dir, '..');
const V1 = process.env.OPENCODE1_BIN ?? 'opencode';
const V2 = process.env.OPENCODE2_BIN ?? 'opencode2';
const SOCKET = `fixate-npm-${process.pid}`;
const SESSION = 'fixate-npm-direct';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'fixate-npm-direct-')));
let failures = 0;

async function exec(
  cmd: string[],
  options: {env?: Record<string, string>; cwd?: string} = {},
): Promise<{stdout: string; stderr: string; out: string; code: number}> {
  const child = Bun.spawn(cmd, {
    env: options.env ?? (process.env as Record<string, string>),
    cwd: options.cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {stdout, stderr, out: stdout + stderr, code};
}

function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail) console.log(detail.replace(/^/gm, '      | '));
}

async function pack(): Promise<string> {
  const {out, code} = await exec(['bun', 'pm', 'pack', '--destination', base], {
    cwd: ROOT,
  });
  if (code !== 0) throw new Error(out);
  const {name, version} = await Bun.file(join(ROOT, 'package.json')).json();
  return join(base, `${name}-${version}.tgz`);
}

async function serveRegistry(tarball: string): Promise<{
  url: string;
  stop(): void;
}> {
  const bytes = new Uint8Array(await Bun.file(tarball).arrayBuffer());
  const tar = await exec(['tar', '-xzOf', tarball, 'package/package.json']);
  if (tar.code !== 0) {
    throw new Error(`failed to read package.json from ${tarball}: ${tar.out}`);
  }
  const manifest = JSON.parse(tar.stdout) as {name: string; version: string};
  const hash = (algorithm: string, encoding: 'base64' | 'hex') =>
    createHash(algorithm).update(bytes).digest(encoding);
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request): Promise<Response> {
      const {pathname, search} = new URL(request.url);
      if (
        pathname === `/${manifest.name}` ||
        pathname === `/${manifest.name}/${manifest.version}`
      ) {
        const {name, version} = manifest;
        const dist = {
          integrity: `sha512-${hash('sha512', 'base64')}`,
          shasum: hash('sha1', 'hex'),
          tarball: `${new URL(request.url).origin}/-/package.tgz`,
        };
        if (pathname === `/${manifest.name}/${version}`) {
          return Response.json({...manifest, dist});
        }
        return Response.json({
          name,
          'dist-tags': {latest: version},
          versions: {[version]: {...manifest, dist}},
        });
      }
      if (pathname.startsWith('/model')) {
        modelRequests++;
        return new Response('inert', {status: 400});
      }
      if (pathname === '/-/package.tgz') return new Response(bytes);
      const upstream = await fetch(
        `https://registry.npmjs.org${pathname}${search}`,
        {headers: {accept: request.headers.get('accept') ?? '*/*'}},
      );
      return new Response(await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: {
          'content-type':
            upstream.headers.get('content-type') ?? 'application/json',
        },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/`,
    stop: () => void server.stop(true),
  };
}

let modelRequests = 0;

/**
 * Config common to both hosts. The only usable provider is this script's own
 * server, which refuses and counts; a host needs one to accept a command.
 */
const inert = (registry: string) => ({
  enabled_providers: ['inert'],
  model: 'inert/none',
  permission: {'*': 'deny'},
  provider: {
    inert: {
      npm: '@ai-sdk/openai-compatible',
      name: 'Inert',
      options: {baseURL: `${registry}model`, apiKey: 'none'},
      models: {none: {name: 'None', limit: {context: 100000, output: 1000}}},
    },
  },
});

function writeConfig(box: Sandbox, file: string, value: object): void {
  writeFileSync(join(box.config, file), JSON.stringify(value));
}

interface Sandbox {
  work: string;
  config: string;
  env: Record<string, string>;
}

async function sandbox(name: string, registry: string): Promise<Sandbox> {
  const dir = join(base, name);
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  const config = join(home, '.config', 'opencode');
  mkdirSync(config, {recursive: true});
  mkdirSync(work, {recursive: true});
  await exec(['git', 'init', '-q', work]);
  writeFileSync(join(home, '.npmrc'), `registry=${registry}\n`);
  return {
    work,
    config,
    env: {
      PATH: process.env.PATH ?? '',
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'),
      XDG_CACHE_HOME: join(home, 'cache'),
      npm_config_registry: registry,
      // A spec misread as a Git shorthand must fail, not prompt for a key.
      GIT_SSH_COMMAND: 'false',
      GIT_TERMINAL_PROMPT: '0',
      ...Object.fromEntries(
        ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].map(name => [
          name,
          'http://127.0.0.1:9',
        ]),
      ),
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    },
  };
}

/** Enough goals that the dashboard must scroll to show the last one. */
const GOALS = 14;
const OWNER = 'ses_npmdirect00000000000000001';

function seed(stateRoot: string, condition: string, revision: number): void {
  const now = Date.now();
  const goals = Array.from({length: GOALS}, (_, i) => ({
    goalId: `goal${i}-0000-4000-8000-00000000000${i % 10}`,
    sessionID: OWNER,
    revision,
    condition: i === 0 ? condition : `filler goal ${i}`,
    status: 'paused',
    stopReason: 'paused',
    createdAt: now + i,
    updatedAt: now,
  }));
  const dir = join(stateRoot, 'sessions', OWNER);
  mkdirSync(dir, {recursive: true});
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({version: 1, goals, results: []}),
  );
}

const tmux = (...args: string[]) =>
  exec(['tmux', '-L', SOCKET, '-f', '/dev/null', ...args]);
const pane = () => tmux('capture-pane', '-p', '-t', `${SESSION}:0`);
const key = (name: string) => tmux('send-keys', '-t', `${SESSION}:0`, name);
const text = (value: string) =>
  tmux('send-keys', '-t', `${SESSION}:0`, '-l', value);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function startTui(box: Sandbox, command: string[]): Promise<void> {
  await tmux('kill-session', '-t', SESSION);
  const env = Object.entries(box.env).map(([k, v]) => `${k}=${quote(v)}`);
  await tmux(
    ...['new-session', '-d', '-s', SESSION, '-x', '180', '-y', '45'],
    ...['-c', box.work],
    `cd ${quote(box.work)} && exec env -i ${env.join(' ')} ${command.map(quote).join(' ')}`,
  );
}

async function until(
  predicate: (frame: string) => boolean,
  timeoutMs = 30_000,
): Promise<{ok: boolean; frame: string}> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frame = (await pane()).out;
    if (predicate(frame)) return {ok: true, frame};
    if (Date.now() > deadline) return {ok: false, frame};
    await Bun.sleep(250);
  }
}

/** The palette's own search field, empty; the composer never renders this. */
const paletteOpen = (frame: string) =>
  /\b(Search|Commands)\b[^\n]*\besc\b|^\s*Search\s*$/m.test(frame);

/** Opens the dashboard from the palette, retrying while plugins load. */
async function openDashboard(): Promise<{ok: boolean; frame: string}> {
  let last = '';
  for (let attempt = 0; attempt < 10; attempt++) {
    await key('C-p');
    const palette = await until(paletteOpen, 4000);
    last = palette.frame;
    if (!palette.ok) continue;
    await text('Fixate: Dash');
    const found = await until(f => /Fixate: Dashboard/.test(f), 3000);
    last = found.frame;
    if (found.ok) {
      await key('Enter');
      return until(f => f.includes('SEEDED-GOAL'), 10_000);
    }
    await key('Escape');
    await until(f => !paletteOpen(f) && !f.includes('Fixate: Dash'), 4000);
  }
  return {ok: false, frame: last};
}

async function exerciseDashboard(label: string, stateRoot: string) {
  const opened = await openDashboard();
  check(
    `${label}: dashboard opens on persisted goals`,
    opened.ok,
    opened.frame,
  );
  seed(stateRoot, 'LIVE-UPDATE', 2);
  const live = await until(f => f.includes('LIVE-UPDATE'), 10_000);
  check(`${label}: dashboard repaints when state changes`, live.ok, live.frame);
}

async function exerciseScroll(label: string): Promise<void> {
  const before = (await pane()).out;
  let frame = before;
  for (let i = 0; i < 4; i++) await key('PageDown');
  const down = await until(f => !f.includes('LIVE-UPDATE'), 5000);
  frame = down.frame;
  check(`${label}: PageDown scrolls`, down.ok && frame !== before, frame);
  for (let i = 0; i < 4; i++) await key('PageUp');
  const up = await until(f => f.includes('LIVE-UPDATE'), 5000);
  check(`${label}: PageUp scrolls back`, up.ok, up.frame);
}

async function exerciseReceipt(label: string): Promise<void> {
  await key('Escape');
  const idle = await until(f => /Ask anything/.test(f), 10_000);
  if (idle.ok) await text('/goal list');
  // Submit only a composer that was empty and now holds the command.
  const ready = idle.ok
    ? await until(f => /┃\s+\/goal list\s*$/m.test(f), 5000)
    : idle;
  if (ready.ok) await key('Enter');
  const receipt = ready.ok
    ? await until(f => f.includes('Esc/Enter close'), 20_000)
    : ready;
  check(
    `${label}: /goal shows a passive receipt without a model`,
    receipt.ok && !receipt.frame.includes('esc interrupt'),
    receipt.frame,
  );
}

const failedPlugin = (frame: string) => /plugins? failed/i.test(frame);

interface ListedPlugin {
  id?: string;
  features: Record<string, boolean>;
  source: {type: string; path?: string; target?: string};
  state: {status: string; error?: string};
}

/**
 * A server started OUTSIDE the workspace, as the shared background service is:
 * every location-less request it receives resolves to the wrong directory.
 */
async function startServer(box: Sandbox): Promise<{
  url: string;
  env: Record<string, string>;
  list(): Promise<ListedPlugin | undefined>;
  stop(): Promise<void>;
}> {
  const elsewhere = join(box.work, '..', 'elsewhere');
  mkdirSync(elsewhere, {recursive: true});
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  });
  const port = String(probe.port);
  await probe.stop(true);
  const password = crypto.randomUUID();
  const env = {...box.env, OPENCODE_PASSWORD: password};
  const child = Bun.spawn(
    [V2, 'serve', '--hostname', '127.0.0.1', '--port', port],
    {env, cwd: elsewhere, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore'},
  );
  const url = `http://127.0.0.1:${port}`;
  const query = new URLSearchParams({'location[directory]': box.work});
  return {
    url,
    env,
    async list() {
      const deadline = Date.now() + 60_000;
      let lastFound: ListedPlugin | undefined;
      for (;;) {
        try {
          const response = await fetch(`${url}/api/plugin?${query}`, {
            headers: {authorization: `Basic ${btoa(`opencode:${password}`)}`},
          });
          const body = (await response.json()) as {data: ListedPlugin[]};
          const found = body.data.find(
            p => p.id === 'fixate-on' || p.source.target === 'fixate-on',
          );
          if (found) {
            lastFound = found;
            if (found.state.status !== 'loading') return found;
          }
        } catch {
          // Still starting.
        }
        if (Date.now() > deadline) return lastFound;
        await Bun.sleep(500);
      }
    },
    async stop() {
      child.kill();
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          child.exited,
          new Promise<void>(resolve => {
            killTimer = setTimeout(() => {
              child.kill('SIGKILL');
              resolve();
            }, 5000);
          }),
        ]);
      } finally {
        clearTimeout(killTimer);
      }
      await child.exited;
    },
  };
}

async function exerciseV2(
  label: string,
  box: Sandbox,
  expectSource: string,
  configure: (stateRoot: string) => void,
): Promise<void> {
  configure('custom-state');
  // Only opencode.json names the root; a decoy sits at the default one.
  const stateRoot = join(box.work, 'custom-state');
  seed(stateRoot, 'SEEDED-GOAL', 1);
  seed(join(box.work, '.opencode', 'goals'), 'DECOY-GOAL', 9);
  const server = await startServer(box);
  try {
    const listed = await server.list();
    check(
      `${label}: plugin.list reports an active server+tui ${expectSource} plugin`,
      listed?.state.status === 'active' &&
        listed.features.server === true &&
        listed.features.tui === true &&
        listed.source.type === expectSource,
      JSON.stringify(listed, null, 1),
    );
    await startTui({...box, env: server.env}, [V2, '--server', server.url]);
    await exerciseDashboard(label, stateRoot);
    const {out} = await pane();
    check(
      `${label}: ignores the decoy at the default state root`,
      !out.includes('DECOY-GOAL'),
      out,
    );
    check(`${label}: no plugin failed`, !failedPlugin(out), out);
    await exerciseScroll(label);
    // The host announces no plugin change when only an option does.
    seed(join(box.work, 'moved-state'), 'MOVED-GOAL', 1);
    configure('moved-state');
    const moved = await until(
      f => f.includes('MOVED-GOAL') && !f.includes('LIVE-UPDATE'),
      30_000,
    );
    check(
      `${label}: follows a stateRoot edited in opencode.json`,
      moved.ok,
      moved.frame,
    );
    await exerciseReceipt(label);
  } finally {
    await tmux('kill-session', '-t', SESSION);
    await server.stop();
  }
}

const scenarios: Record<string, (registry: string) => Promise<void>> = {
  async v2(registry) {
    const box = await sandbox('v2', registry);
    const add = await exec([V2, 'plugin', 'add', 'fixate-on'], {
      env: box.env,
      cwd: box.work,
    });
    const file = join(box.config, 'opencode.json');
    check(
      'v2 npm: plugin add installs from the registry',
      add.code === 0,
      add.out,
    );
    if (add.code !== 0) return;
    const written = readFileSync(file, 'utf8');
    check(
      'v2 npm: plugin add writes one opencode.json entry',
      JSON.stringify(JSON.parse(written).plugins) === '["fixate-on"]',
      written,
    );
    await exerciseV2('v2 npm', box, 'package', stateRoot =>
      writeConfig(box, 'opencode.json', {
        ...inert(registry),
        plugins: [{package: 'fixate-on', options: {stateRoot}}],
      }),
    );
  },

  async local(registry) {
    const box = await sandbox('local', registry);
    await exerciseV2('v2 local checkout', box, 'local', stateRoot =>
      writeConfig(box, 'opencode.json', {
        ...inert(registry),
        plugins: [{package: `file://${ROOT}`, options: {stateRoot}}],
      }),
    );
  },

  async v1(registry) {
    const box = await sandbox('v1', registry);
    writeConfig(box, 'opencode.json', {
      ...inert(registry),
      plugin: ['fixate-on'],
    });
    writeConfig(box, 'tui.json', {plugin: ['fixate-on']});
    const stateRoot = join(box.work, '.opencode', 'goals');
    seed(stateRoot, 'SEEDED-GOAL', 1);
    try {
      await startTui(box, [V1, box.work]);
      await exerciseDashboard('v1 npm', stateRoot);
      const debugConfig = await exec([V1, 'debug', 'config'], {
        env: box.env,
        cwd: box.work,
      });
      check(
        'v1 npm: the server entry loaded from the same package',
        debugConfig.out.includes('goal-verify'),
        debugConfig.out,
      );
    } finally {
      await tmux('kill-session', '-t', SESSION);
    }
  },
};

const selected = process.argv.slice(2);
const runList = selected.length ? selected : Object.keys(scenarios);
let registry: Awaited<ReturnType<typeof serveRegistry>> | undefined;
try {
  for (const name of runList) {
    if (!scenarios[name]) throw new Error(`Unknown scenario: ${name}`);
  }
  registry = await serveRegistry(await pack());
  const bins: string[] = [];
  if (runList.includes('v1')) bins.push(V1);
  if (runList.includes('v2') || runList.includes('local')) bins.push(V2);
  for (const bin of bins)
    console.log(`host  ${bin} ${(await exec([bin, '--version'])).out.trim()}`);
  for (const name of runList) {
    await scenarios[name]!(registry.url);
  }
} finally {
  await tmux('kill-session', '-t', SESSION);
  registry?.stop();
  rmSync(base, {recursive: true, force: true});
}
check('no model request was made', modelRequests === 0, `${modelRequests}`);
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
