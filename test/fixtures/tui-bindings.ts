import assert from 'node:assert/strict';

type Binding = {
  cmd: string;
  key: string;
};

// OpenTUI's native renderer must live in its own process. Feed it the
// bindings registered at plugin setup, including the host's comma expander.
export function checkTerminalBindings(major: 1 | 2, bindings: Binding[]) {
  const result = Bun.spawnSync([
    process.execPath,
    import.meta.path,
    String(major),
    JSON.stringify(bindings),
  ]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
}

if (import.meta.main) {
  const {TextareaRenderable} = await import('@opentui/core');
  const {createTestRenderer} = await import('@opentui/core/testing');
  const {createDefaultOpenTuiKeymap} = await import('@opentui/keymap/opentui');
  const addons = await import('@opentui/keymap/addons/opentui');
  const bindings: Binding[] = JSON.parse(process.argv[3]);
  const actions: Record<string, string> = {
    d: 'dashboard',
    p: 'pause',
    r: 'resume',
    c: 'clear',
    e: 'edit',
    k: 'checkpoint',
  };
  if (process.argv[2] === '2')
    Object.assign(actions, {f: 'focus', a: 'add', h: 'handback'});
  assert.equal(bindings.length, Object.keys(actions).length);
  for (const kittyKeyboard of [false, true]) {
    const {renderer, renderOnce} = await createTestRenderer({
      width: 84,
      height: 22,
      kittyKeyboard,
    });
    const area = new TextareaRenderable(renderer, {
      id: 'prompt',
      width: 72,
      height: 4,
    });
    renderer.root.add(area);
    area.focus();
    await renderOnce();
    const km = createDefaultOpenTuiKeymap(renderer);
    const called: string[] = [];
    const cleanup = [
      addons.registerCommaBindings(km),
      addons.registerBaseLayoutFallback(km),
      addons.registerEscapeClearsPendingSequence(km),
      addons.registerBackspacePopsPendingSequence(km),
    ];
    const send = async (code: string) => {
      renderer.stdin.emit('data', Buffer.from(code));
      await renderOnce();
    };
    try {
      cleanup.push(
        km.registerLayer({
          bindings: [
            {
              key: 'ctrl+g',
              cmd: () => {
                called.push('host');
              },
            },
          ],
        }),
      );
      cleanup.push(
        km.registerLayer({
          bindings,
          commands: bindings.map(({cmd}) => ({
            name: cmd,
            run: () => {
              called.push(cmd);
            },
          })),
        }),
      );
      const text = Object.keys(actions).join('') + 's';
      for (const key of text) await send(key);
      await send('\x07');
      assert.deepEqual(called, ['host']);
      assert.equal(area.plainText, text);
      for (const prefix of kittyKeyboard
        ? ['\x1b[121;5u', '\x1b[103;6u']
        : ['\x19']) {
        await send(prefix);
        await send('\x1b');
        await Bun.sleep(40);
        await renderOnce();
        assert.equal(km.getPendingSequence().length, 0);
        const before = called.length;
        await send(prefix);
        await send('s');
        assert.equal(called.length, before);
        const draft = area.plainText;
        for (const [key, verb] of Object.entries(actions)) {
          const count = called.length;
          await send(prefix);
          assert.equal(km.getPendingSequence().length, 1, verb);
          await send(key);
          assert.equal(called.length, count + 1);
          assert.equal(called.at(-1), 'fixate-on.' + verb);
          assert.equal(km.getPendingSequence().length, 0);
        }
        assert.equal(area.plainText, draft);
      }
    } finally {
      cleanup.reverse().forEach(fn => fn());
      renderer.destroy();
    }
  }
}
