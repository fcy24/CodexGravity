// Phase 3+: Persistent Gateway Pairing Config & Monthly Traffic Quota Tracker
// Stores user-local state under %LOCALAPPDATA%\CodexGravity (never inside repo, never committed to Git).
// Security rule: NEVER log, export, or transmit ngrok authtoken or Codex account credentials.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const NGROK_FREE_MONTHLY_BYTES = 1024 * 1024 * 1024; // 1 GB / month
export const NGROK_FREE_MONTHLY_REQUESTS = 20000; // 20,000 HTTP requests / month

export function getDefaultStateDir() {
  if (process.env.CODEXGRAVITY_STATE_DIR) {
    return path.resolve(process.env.CODEXGRAVITY_STATE_DIR);
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.codexgravity');
  return path.join(base, 'CodexGravity');
}

function currentMonthKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export class GatewayStore {
  constructor(stateDir = getDefaultStateDir()) {
    this.stateDir = stateDir;
    this.configPath = path.join(stateDir, 'gateway-config.json');
    this.secretPath = path.join(stateDir, 'tunnel-secret.json');
    this.trafficPath = path.join(stateDir, 'traffic-stats.json');
    fs.mkdirSync(this.stateDir, { recursive: true });
  }

  loadConfig({ rotateToken = false } = {}) {
    let cfg = {};
    if (fs.existsSync(this.configPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      } catch {
        cfg = {};
      }
    }

    let dirty = false;
    if (!cfg.pairToken || rotateToken) {
      cfg.pairToken = crypto.randomBytes(24).toString('hex');
      cfg.pairTokenCreatedAt = new Date().toISOString();
      dirty = true;
    }
    if (!cfg.tunnelMode) {
      cfg.tunnelMode = 'auto'; // auto | ngrok | cloudflare | none
      dirty = true;
    }
    if (cfg.ngrokDomain === undefined) {
      cfg.ngrokDomain = '';
      dirty = true;
    }

    if (dirty) this.saveConfig(cfg);
    return cfg;
  }

  saveConfig(cfg) {
    fs.writeFileSync(this.configPath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  // Keep ngrok authtoken isolated in a local-only secret file (or env NGROK_AUTHTOKEN); never returned to mobile
  getNgrokAuthtoken() {
    if (process.env.NGROK_AUTHTOKEN && process.env.NGROK_AUTHTOKEN.trim()) {
      return process.env.NGROK_AUTHTOKEN.trim();
    }
    if (fs.existsSync(this.secretPath)) {
      try {
        const s = JSON.parse(fs.readFileSync(this.secretPath, 'utf8'));
        if (s.ngrokAuthtoken) return String(s.ngrokAuthtoken).trim();
      } catch {}
    }
    return '';
  }

  saveNgrokCredentials({ domain, authtoken }) {
    const cfg = this.loadConfig();
    if (domain !== undefined) {
      cfg.ngrokDomain = String(domain).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      if (cfg.ngrokDomain) cfg.tunnelMode = 'ngrok';
      this.saveConfig(cfg);
    }
    if (authtoken !== undefined && String(authtoken).trim()) {
      fs.writeFileSync(
        this.secretPath,
        JSON.stringify({ ngrokAuthtoken: String(authtoken).trim(), updatedAt: new Date().toISOString() }, null, 2),
        { encoding: 'utf8', mode: 0o600 }
      );
    }
    return cfg;
  }
}

export class TrafficTracker {
  constructor(stateDir = getDefaultStateDir(), {
    monthlyByteLimit = NGROK_FREE_MONTHLY_BYTES,
    monthlyRequestLimit = NGROK_FREE_MONTHLY_REQUESTS,
    flushIntervalMs = 15000,
  } = {}) {
    this.trafficPath = path.join(stateDir, 'traffic-stats.json');
    this.monthlyByteLimit = monthlyByteLimit;
    this.monthlyRequestLimit = monthlyRequestLimit;
    this._dirty = false;
    this._timer = null;

    fs.mkdirSync(stateDir, { recursive: true });
    this.stats = this._loadOrReset();

    if (flushIntervalMs > 0) {
      this._timer = setInterval(() => this.flush(), flushIntervalMs);
      if (typeof this._timer.unref === 'function') this._timer.unref();
    }
  }

  _loadOrReset(now = new Date()) {
    const month = currentMonthKey(now);
    if (fs.existsSync(this.trafficPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.trafficPath, 'utf8'));
        if (parsed && parsed.month === month) {
          return {
            month,
            bytesOut: Number(parsed.bytesOut || 0),
            bytesIn: Number(parsed.bytesIn || 0),
            httpRequests: Number(parsed.httpRequests || 0),
            wsFramesOut: Number(parsed.wsFramesOut || 0),
            wsFramesIn: Number(parsed.wsFramesIn || 0),
          };
        }
      } catch {}
    }
    return { month, bytesOut: 0, bytesIn: 0, httpRequests: 0, wsFramesOut: 0, wsFramesIn: 0 };
  }

  _ensureMonth() {
    const m = currentMonthKey();
    if (this.stats.month !== m) {
      this.stats = { month: m, bytesOut: 0, bytesIn: 0, httpRequests: 0, wsFramesOut: 0, wsFramesIn: 0 };
      this._dirty = true;
    }
  }

  recordHttpRequest(bytesIn = 0, bytesOut = 0) {
    this._ensureMonth();
    this.stats.httpRequests += 1;
    this.stats.bytesIn += Math.max(0, Number(bytesIn) || 0);
    this.stats.bytesOut += Math.max(0, Number(bytesOut) || 0);
    this._dirty = true;
  }

  recordWsOut(bytes = 0) {
    this._ensureMonth();
    this.stats.wsFramesOut += 1;
    this.stats.bytesOut += Math.max(0, Number(bytes) || 0);
    this._dirty = true;
  }

  recordWsIn(bytes = 0) {
    this._ensureMonth();
    this.stats.wsFramesIn += 1;
    this.stats.bytesIn += Math.max(0, Number(bytes) || 0);
    this._dirty = true;
  }

  getSummary() {
    this._ensureMonth();
    const bytesPercent = Number(((this.stats.bytesOut / this.monthlyByteLimit) * 100).toFixed(2));
    const reqPercent = Number(((this.stats.httpRequests / this.monthlyRequestLimit) * 100).toFixed(2));
    const maxPct = Math.max(bytesPercent, reqPercent);
    const warningLevel = maxPct >= 95 ? 'critical' : maxPct >= 80 ? 'warn' : 'ok';
    return {
      month: this.stats.month,
      bytesOut: this.stats.bytesOut,
      bytesIn: this.stats.bytesIn,
      httpRequests: this.stats.httpRequests,
      wsFramesOut: this.stats.wsFramesOut,
      wsFramesIn: this.stats.wsFramesIn,
      monthlyByteLimit: this.monthlyByteLimit,
      monthlyRequestLimit: this.monthlyRequestLimit,
      bytesPercent,
      reqPercent,
      warningLevel,
    };
  }

  flush() {
    if (!this._dirty) return;
    this._dirty = false;
    try {
      fs.writeFileSync(this.trafficPath, JSON.stringify(this.stats, null, 2), 'utf8');
    } catch {}
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.flush();
  }
}
