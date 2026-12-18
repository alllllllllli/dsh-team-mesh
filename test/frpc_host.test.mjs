import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../src/iroh-link/frpc-host.ps1', import.meta.url));

for (const format of ['ini', 'toml']) {
  test('frpc-host 离线渲染 ' + format + '：只改指定代理，不启动 frpc，不记录凭据',
    { skip: process.platform !== 'win32' }, (t) => {
      assert.ok(fs.readFileSync(script).every(byte => byte < 128));
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frpc config-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const read = name => fs.readFileSync(path.join(root, name), 'utf8');
      const template = format === 'ini'
        ? '[common]\ntoken = test-only-secret\n[dsh]\nlocal_port = 10\n[other]\nlocal_port = 11\n'
        : 'auth.token = "test-only-secret"\n[[proxies]]\nname = "dsh"\nlocalIP = "192.0.2.1"\n[[proxies]]\nname = "other"\nlocalPort = 11\n';
      fs.writeFileSync(path.join(root, 'frpc.template.' + format), template);
      for (const port of [54100, 54101]) {
        const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script,
          '-Root', root, '-LocalPort', String(port), '-ConfigOnly', '-Once'], {
          windowsHide: true, timeout: 15000, encoding: 'utf8',
          env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: root, TMP: root },
        });
        assert.equal(child.status, 0, child.stderr);
        const state = JSON.parse(read('state.json'));
        assert.equal(state.ok, true);
        assert.equal(state.running, false);
        assert.equal(state.spawned, false);
        assert.equal(state.format, format);
        assert.equal(state.dshPort, port);
        assert.doesNotMatch([read('state.json'), read('frpc-host.log'), child.stdout, child.stderr].join(''), /test-only-secret/);
        const rendered = read('frpc.' + format);
        assert.ok(rendered.includes('127.0.0.1'));
        assert.ok(rendered.includes((format === 'ini' ? 'local_port = ' : 'localPort = ') + port));
        assert.match(rendered, /other[\s\S]*local_?port = 11/i);
        assert.equal(read('frpc.template.' + format), template);
      }
    });
}
