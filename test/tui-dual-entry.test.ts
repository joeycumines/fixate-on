// tui-dual-entry.test.ts — one `./tui` bundle serves both host generations from
// an npm install.
//
// OpenCode 2.x cannot select a package subpath and auto-loads `./tui` for every
// server plugin that exports it. Measured on 2.4.3 with the previous package: a
// 1.x-only module there is rejected ("Invalid V2 TUI plugin module") and the
// companion is unreachable. The predicates below mirror the two host loaders.
import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {builtinModules} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildPluginBundles, RUNTIME_EXTERNALS} from '../scripts/bundle.ts';

const ROOT = join(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const dist = mkdtempSync(join(tmpdir(), 'fixate-dual-entry-'));
const BUNDLES = ['plugin.js', 'tui.js', 'tui-v2.js'];
const SERVER_EXTERNALS = ['zod'] as const;

beforeAll(async () => {
  const built = await buildPluginBundles(dist);
  expect(built.success, built.logs.map(String).join('\n')).toBe(true);
  symlinkSync(
    join(ROOT, 'node_modules'),
    join(dist, 'node_modules'),
    'junction',
  );
});
afterAll(() => rmSync(dist, {recursive: true, force: true}));

/** 1.x `readV1Plugin(mod, spec, "tui")`, v1.19.6 packages/opencode/src/plugin/shared.ts. */
function acceptedByV1(value: Record<string, unknown>): boolean {
  return typeof value.tui === 'function' && value.server === undefined;
}
/** 2.x `isPlugin`, v2.4.3 packages/tui/src/plugin/context.tsx. */
function acceptedByV2(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.setup === 'function'
  );
}

/** Imports a built bundle the way a host does, in a process of its own. */
async function defaultExportShape(
  bundle: string,
): Promise<Record<string, unknown>> {
  const child = Bun.spawn(
    [
      process.execPath,
      '--conditions=browser',
      '-e',
      `const {default: d} = await import(${JSON.stringify(pathToFileURL(join(dist, bundle)).href)});
       console.log(JSON.stringify(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === 'function' ? '[fn]' : v]))));
       process.exit(0);`,
    ],
    {stdout: 'pipe', stderr: 'pipe', cwd: dist},
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(out, err).not.toBe('');
  return Object.fromEntries(
    Object.entries(JSON.parse(out) as Record<string, unknown>).map(([k, v]) => [
      k,
      v === '[fn]' ? () => {} : v,
    ]),
  );
}

describe('the built entries', () => {
  test('./tui is accepted by both TUI loaders', async () => {
    const entry = await defaultExportShape('tui.js');
    expect(Object.keys(entry).sort()).toEqual(['id', 'setup', 'tui']);
    expect(acceptedByV1(entry)).toBe(true);
    expect(acceptedByV2(entry)).toBe(true);
  }, 20_000);

  test('the deprecated ./tui-v2 alias still loads on 2.x', async () => {
    expect(acceptedByV2(await defaultExportShape('tui-v2.js'))).toBe(true);
  }, 20_000);

  test.each(BUNDLES)(
    '%s imports only builtins and packages a host provides or npm installs',
    async bundle => {
      const transpiler = new Bun.Transpiler({loader: 'js', target: 'bun'});
      const imports = transpiler
        .scanImports(await Bun.file(join(dist, bundle)).text())
        .map(i => i.path);
      expect(imports.length).toBeGreaterThan(0);
      const externals =
        bundle === 'plugin.js' ? SERVER_EXTERNALS : RUNTIME_EXTERNALS;
      const allowed = new Set<string>([
        ...builtinModules,
        ...builtinModules.map(m => `node:${m}`),
        ...externals,
      ]);
      // The exact specifier matters: the hosts bridge `solid-js` and
      // `@opentui/solid`, and an unbridged subpath would load a shadow copy.
      expect(imports.filter(path => !allowed.has(path))).toEqual([]);
      expect(imports.filter(path => path.startsWith('.'))).toEqual([]);
    },
  );

  test.each(['tui.js', 'tui-v2.js'])(
    '%s bundles no copy of a host singleton',
    async bundle => {
      const text = await Bun.file(join(dist, bundle)).text();
      for (const marker of ['node_modules/solid-js', 'node_modules/@opentui'])
        expect(text).not.toContain(marker);
    },
  );
});

describe('the package manifest', () => {
  test('./tui resolves to the dual entry, beside the server entries', () => {
    const exports = manifest.exports as Record<string, {import: string}>;
    expect(exports['./tui'].import).toBe('./plugin/fixate-on/tui.js');
    expect(exports['./server'].import).toBe('./plugin/fixate-on/plugin.js');
    expect(exports['.'].import).toBe('./plugin/fixate-on/plugin.js');
  });

  // The 1.x loader refuses an npm plugin whose range excludes the running host.
  test('engines.opencode admits both supported generations only', () => {
    const range = manifest.engines.opencode as string;
    for (const version of ['1.17.18', '1.19.6', '2.0.0', '2.4.3'])
      expect(Bun.semver.satisfies(version, range), version).toBe(true);
    for (const version of ['1.17.17', '3.0.0'])
      expect(Bun.semver.satisfies(version, range), version).toBe(false);
  });

  test('every peer is optional, so no install shadows a host singleton', () => {
    for (const peer of Object.keys(manifest.peerDependencies))
      expect(manifest.peerDependenciesMeta[peer]?.optional, peer).toBe(true);
    for (const singleton of ['solid-js', '@opentui/solid', '@opentui/core'])
      expect(manifest.dependencies).not.toHaveProperty(singleton);
  });
});

test('the package scripts cannot discover suites outside ./test', () => {
  for (const [name, script] of Object.entries(
    manifest.scripts as Record<string, string>,
  )) {
    // A bare `test/…` argument is a substring filter over the whole checkout.
    expect(script, name).not.toMatch(/bun test[^&]*\s(?!\.\/)test\//);
  }
});
