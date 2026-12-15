// Phase 1: Official codex app-server & MSIX Desktop Process Manager with Fault Recovery
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { EXPECTED_APP_ID } from './compat.mjs';

export function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForTcpPort(port, host = '127.0.0.1', timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const s = net.createConnection({ port, host });
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => { s.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

export class ProcessManager extends EventEmitter {
  constructor({ compat, runtimeDir = path.join(os.tmpdir(), 'codexgravity-runtime') }) {
    super();
    this.compat = compat;
    this.runtimeDir = runtimeDir;
    this.appServerProc = null;
    this.appServerPort = null;
    this.appServerToken = null;
    this.tokenFilePath = null;
    this.launcherCmdPath = null;
    this.stopping = false;
    this.restartCount = 0;
    this.maxRestarts = 5;
  }

  get appServerUrl() {
    return this.appServerPort ? `ws://127.0.0.1:${this.appServerPort}` : null;
  }

  async startAppServer() {
    this.stopping = false;
    fs.mkdirSync(this.runtimeDir, { recursive: true });

    this.appServerPort = await allocateFreePort('127.0.0.1');
    this.appServerToken = crypto.randomBytes(32).toString('hex');
    this.tokenFilePath = path.join(this.runtimeDir, `app-token-${process.pid}.txt`);
    fs.writeFileSync(this.tokenFilePath, this.appServerToken, { encoding: 'utf8', mode: 0o600 });

    const args = [
      'app-server',
      '--listen',
      this.appServerUrl,
      '--ws-auth',
      'capability-token',
      '--ws-token-file',
      this.tokenFilePath,
    ];

    this.appServerProc = spawn(this.compat.codexExe, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.appServerProc.stderr?.on('data', (chunk) => {
      this.emit('appServer:stderr', chunk.toString('utf8'));
    });

    this.appServerProc.once('exit', (code, signal) => {
      const wasStopping = this.stopping;
      this.appServerProc = null;
      this.emit('appServer:exit', { code, signal, expected: wasStopping });
      if (!wasStopping && this.restartCount < this.maxRestarts) {
        this.restartCount++;
        const delayMs = Math.min(1000 * this.restartCount, 5000);
        this.emit('appServer:restarting', { attempt: this.restartCount, delayMs });
        setTimeout(() => {
          if (!this.stopping) {
            this.startAppServer()
              .then((info) => this.emit('appServer:restarted', info))
              .catch((err) => this.emit('error', err));
          }
        }, delayMs);
      }
    });

    const ready = await waitForTcpPort(this.appServerPort, '127.0.0.1', 12000);
    if (!ready) {
      throw new Error(`Official codex app-server failed to listen on 127.0.0.1:${this.appServerPort}`);
    }

    return {
      pid: this.appServerProc.pid,
      port: this.appServerPort,
      url: this.appServerUrl,
      token: this.appServerToken,
    };
  }

  launchNativeDesktop(proxyWsUrl) {
    if (!this.compat?.ok) {
      throw new Error(`Codex Desktop 兼容性检查未通过: ${(this.compat?.errors || []).join('; ')}`);
    }
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    this.launcherCmdPath = path.join(this.runtimeDir, `launch-desktop-${process.pid}.cmd`);

    // Pure ASCII cmd launcher to avoid any encoding ambiguity inside MSIX container
    const cmdContent =
      `@echo off\r\n` +
      `set CODEX_APP_SERVER_WS_URL=${proxyWsUrl}\r\n` +
      `start "" "${this.compat.chatGptExe}"\r\n`;
    fs.writeFileSync(this.launcherCmdPath, cmdContent, 'ascii');

    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Invoke-CommandInDesktopPackage -PackageFamilyName '${this.compat.packageFamilyName}' -AppId '${EXPECTED_APP_ID}' -Command 'cmd.exe' -Args '/c "${this.launcherCmdPath}"' -PreventBreakaway`,
      ],
      { encoding: 'utf8', timeout: 15000 }
    );

    this.emit('desktop:launched', { packageFamilyName: this.compat.packageFamilyName });
  }

  async stop({ closeDesktop = false } = {}) {
    this.stopping = true;
    if (this.appServerProc && !this.appServerProc.killed) {
      try { this.appServerProc.kill('SIGTERM'); } catch {}
      await new Promise((r) => setTimeout(r, 400));
      if (this.appServerProc && !this.appServerProc.killed) {
        try { this.appServerProc.kill('SIGKILL'); } catch {}
      }
    }
    this.appServerProc = null;

    if (closeDesktop && process.platform === 'win32') {
      try {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-Process -Name "ChatGPT" -ErrorAction SilentlyContinue | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }',
          ],
          { timeout: 5000 }
        );
      } catch {}
    }

    for (const f of [this.tokenFilePath, this.launcherCmdPath]) {
      if (f && fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
  }
}
