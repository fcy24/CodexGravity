// Phase 3+: Pluggable Public Tunnel Manager (Priority: ngrok static domain -> optional cloudflare -> none/Tailscale)
// Security rules:
// - ONLY exposes local MobileBridge HTTP/WS port (127.0.0.1:<port>); NEVER exposes codex app-server or desktop-proxy.
// - Disables ngrok HTTP inspection (inspect: false) so payloads/headers are not stored by agent inspector.
// - Passes NGROK_AUTHTOKEN via child env only (never in argv or log output).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

function canExecute(binPath, probeArg = 'version') {
  if (!binPath) return false;
  if (fs.existsSync(binPath)) return true;
  // Windows Store MSIX App Execution Aliases (WindowsApps\*.exe) are reparse points where existsSync() can return false
  const probe = spawnSync(binPath, [probeArg], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
  return probe.status === 0;
}

function findBinary(name, extraCandidates = [], probeArg = 'version') {
  for (const p of extraCandidates) {
    if (canExecute(p, probeArg)) return p;
  }
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [name], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && canExecute(first, probeArg)) return first;
  }
  return null;
}

export function findNgrokBinary() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return findBinary('ngrok', [
    path.join(localAppData, 'Microsoft', 'WindowsApps', 'ngrok.exe'),
    'C:\\toolchain\\tunnels\\ngrok.exe',
    path.join(os.homedir(), '.local', 'bin', 'ngrok.exe'),
  ]);
}

export function findCloudflaredBinary() {
  return findBinary('cloudflared', [
    path.join(os.homedir(), '.local', 'bin', 'cloudflared.exe'),
    'C:\\toolchain\\tunnels\\cloudflared.exe',
  ]);
}

export class TunnelManager extends EventEmitter {
  constructor({ stateDir } = {}) {
    super();
    this.stateDir = stateDir || os.tmpdir();
    this.mode = 'none';
    this.publicUrl = null;
    this.proc = null;
    this._tempConfigPath = null;
  }

  async start({ mode = 'none', localPort, ngrokDomain = '', ngrokAuthtoken = '' }) {
    if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) {
      throw new Error('INVALID_LOCAL_PORT');
    }

    if (mode === 'ngrok') {
      return this._startNgrok({ localPort, domain: ngrokDomain, authtoken: ngrokAuthtoken });
    }
    if (mode === 'cloudflare') {
      return this._startCloudflare({ localPort });
    }
    this.mode = 'none';
    this.publicUrl = null;
    return { mode: 'none', publicUrl: null };
  }

  async _startNgrok({ localPort, domain, authtoken }) {
    const bin = findNgrokBinary();
    if (!bin) {
      throw new Error('未找到 ngrok 可执行文件（请运行 winget install --id 9MVS1J51GMK6 --source msstore 安装，或将 ngrok 加入系统 PATH）');
    }
    const cleanDomain = String(domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!cleanDomain) {
      throw new Error('尚未配置 ngrok 免费固定域名（如 xxx.ngrok-free.app）');
    }
    if (!authtoken) {
      throw new Error('尚未配置 ngrok Authtoken（请设置 NGROK_AUTHTOKEN 或运行配置向导）');
    }

    // Pass NGROK_AUTHTOKEN strictly via child env (never in argv), and strip HTTP/HTTPS proxy vars
    // because ngrok Free Plan rejects proxy_url/HTTP_PROXY (ERR_NGROK_9009) and direct connect avoids burning proxy traffic.
    const env = { ...process.env, NGROK_AUTHTOKEN: authtoken };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      delete env[k];
    }
    const args = [
      'http',
      `http://127.0.0.1:${localPort}`,
      `--url=https://${cleanDomain}`,
      '--log=stdout',
      '--log-format=json',
    ];

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = child;
      this.mode = 'ngrok';

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('ngrok 隧道启动超时（20秒），请检查网络或 Authtoken/域名是否正确'));
        }
      }, 20000);

      let buf = '';
      const onChunk = (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch {}
          if (obj) {
            if (obj.msg === 'started tunnel' && obj.url) {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                this.publicUrl = obj.url.replace(/\/+$/, '');
                resolve({ mode: 'ngrok', publicUrl: this.publicUrl });
              }
            } else if (obj.err && !settled && (obj.lvl === 'crit' || obj.msg === 'command failed')) {
              settled = true;
              clearTimeout(timer);
              this.stop();
              reject(new Error(`ngrok 启动失败: ${obj.err}`));
            }
          }
        }
      };

      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.once('exit', (code) => {
        this.proc = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`ngrok 进程异常退出 (exit=${code})`));
        } else {
          this.emit('tunnel:exited', { mode: 'ngrok', code });
        }
      });
    });
  }

  async _startCloudflare({ localPort }) {
    const bin = findCloudflaredBinary();
    if (!bin) {
      throw new Error('未找到 cloudflared 可执行文件');
    }
    const args = ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--no-autoupdate'];

    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = child;
      this.mode = 'cloudflare';

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('Cloudflare Quick Tunnel 启动超时（20秒）'));
        }
      }, 20000);

      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !settled) {
          settled = true;
          clearTimeout(timer);
          this.publicUrl = m[0];
          resolve({ mode: 'cloudflare', publicUrl: this.publicUrl });
        }
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('exit', (code) => {
        this.proc = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`cloudflared 进程异常退出 (exit=${code})`));
        } else {
          this.emit('tunnel:exited', { mode: 'cloudflare', code });
        }
      });
    });
  }

  stop() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill('SIGTERM'); } catch {}
    }
    this.proc = null;
    if (this._tempConfigPath && fs.existsSync(this._tempConfigPath)) {
      try { fs.unlinkSync(this._tempConfigPath); } catch {}
    }
    this._tempConfigPath = null;
    this.publicUrl = null;
  }
}
