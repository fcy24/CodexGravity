// Phase 3: Windows Dynamic Keep-Alive (SetThreadExecutionState) & LAN / Tailscale Network Discovery
import os from 'node:os';
import { spawn } from 'node:child_process';

function isTailscaleIp(ip) {
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.x.x - 100.127.x.x)
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateLanIp(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function discoverAccessUrls(port, pairToken) {
  const ifaces = os.networkInterfaces();
  const lan = [];
  const overlay = []; // Tailscale / WireGuard / ZeroTier

  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const url = `http://${addr.address}:${port}/?token=${pairToken}`;
      const baseUrl = `http://${addr.address}:${port}`;
      const entry = { interface: name, address: addr.address, baseUrl, pairUrl: url };

      if (isTailscaleIp(addr.address) || /tailscale|wireguard|wg|zerotier/i.test(name)) {
        overlay.push({ ...entry, kind: 'overlay_vpn' });
      } else if (isPrivateLanIp(addr.address)) {
        // Deprioritize virtual adapters like WSL / Hyper-V / VMware
        const isVirtual = /vEthernet|WSL|VMware|VirtualBox|Hyper-V|Loopback/i.test(name);
        lan.push({ ...entry, kind: isVirtual ? 'virtual_lan' : 'lan', priority: isVirtual ? 2 : 1 });
      }
    }
  }

  lan.sort((a, b) => a.priority - b.priority);
  const preferred = overlay[0] || lan[0] || {
    interface: 'loopback',
    address: '127.0.0.1',
    baseUrl: `http://127.0.0.1:${port}`,
    pairUrl: `http://127.0.0.1:${port}/?token=${pairToken}`,
    kind: 'loopback',
  };

  return {
    preferred,
    lan,
    overlay,
    local: {
      baseUrl: `http://127.0.0.1:${port}`,
      pairUrl: `http://127.0.0.1:${port}/?token=${pairToken}`,
    },
  };
}

export class WindowsKeepAlive {
  constructor({ idleReleaseMs = 60000 } = {}) {
    this.active = false;
    this.idleReleaseMs = idleReleaseMs;
    this._proc = null;
    this._releaseTimer = null;
  }

  setAwake(shouldStayAwake) {
    if (shouldStayAwake) {
      if (this._releaseTimer) {
        clearTimeout(this._releaseTimer);
        this._releaseTimer = null;
      }
      if (process.platform !== 'win32') {
        this.active = true;
        return;
      }
      if (!this.active) {
        this.active = true;
        // Dedicated persistent thread in a tiny hidden helper holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001).
        // Avoids Node thread-pool thread-affinity pitfall; Windows automatically clears state if process exits.
        const script =
          'Add-Type -Namespace Win32 -Name Power -MemberDefinition "[DllImport(\\"kernel32.dll\\")] public static extern uint SetThreadExecutionState(uint esFlags);"; ' +
          '[Win32.Power]::SetThreadExecutionState([uint32]2147483649) | Out-Null; ' +
          'while ($true) { Start-Sleep -Seconds 30 }';
        this._proc = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
          windowsHide: true,
          stdio: 'ignore',
        });
        this._proc.once('exit', () => {
          this._proc = null;
          this.active = false;
        });
      }
    } else if (this.active && !this._releaseTimer) {
      // Hold wake state for a 60s grace window after activity drops to avoid churn across network switches
      this._releaseTimer = setTimeout(() => {
        this._releaseTimer = null;
        this.stop();
      }, this.idleReleaseMs);
      if (typeof this._releaseTimer.unref === 'function') this._releaseTimer.unref();
    }
  }

  stop() {
    if (this._releaseTimer) {
      clearTimeout(this._releaseTimer);
      this._releaseTimer = null;
    }
    this.active = false;
    if (this._proc && !this._proc.killed) {
      try { this._proc.kill('SIGTERM'); } catch {}
    }
    this._proc = null;
  }
}
