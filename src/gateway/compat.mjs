// Phase 1: Windows Codex Desktop MSIX & Protocol Compatibility Detector
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const EXPECTED_PACKAGE_NAME = 'OpenAI.Codex';
export const EXPECTED_APP_ID = 'App';

export function detectCodexInstallation() {
  const result = {
    ok: false,
    platform: process.platform,
    packageName: EXPECTED_PACKAGE_NAME,
    packageFamilyName: null,
    version: null,
    installLocation: null,
    chatGptExe: null,
    codexExe: null,
    codexCliVersion: null,
    invokeInDesktopPackageAvailable: false,
    warnings: [],
    errors: [],
  };

  if (process.platform !== 'win32') {
    result.errors.push('CodexGravity native desktop bridge requires Windows.');
    return result;
  }

  try {
    const psCmd =
      '$p = Get-AppxPackage -Name "OpenAI.Codex" | Select-Object -First 1 Name,PackageFamilyName,Version,InstallLocation; ' +
      '$hasInvoke = [bool](Get-Command Invoke-CommandInDesktopPackage -ErrorAction SilentlyContinue); ' +
      '[PSCustomObject]@{ pkg = $p; hasInvoke = $hasInvoke } | ConvertTo-Json -Compress';
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      timeout: 8000,
    }).trim();

    const parsed = JSON.parse(raw || '{}');
    result.invokeInDesktopPackageAvailable = Boolean(parsed.hasInvoke);
    if (!parsed.pkg || !parsed.pkg.InstallLocation) {
      result.errors.push('未检测到 MSIX 版 OpenAI.Codex 软件包。');
      return result;
    }

    result.packageFamilyName = parsed.pkg.PackageFamilyName;
    result.version = parsed.pkg.Version;
    result.installLocation = parsed.pkg.InstallLocation;

    const chatExe = path.join(result.installLocation, 'app', 'ChatGPT.exe');
    const codexExe = path.join(result.installLocation, 'app', 'resources', 'codex.exe');

    if (fs.existsSync(chatExe)) result.chatGptExe = chatExe;
    else result.errors.push(`未找到桌面可执行文件: ${chatExe}`);

    if (fs.existsSync(codexExe)) {
      result.codexExe = codexExe;
      try {
        result.codexCliVersion = execFileSync(codexExe, ['--version'], {
          encoding: 'utf8',
          timeout: 5000,
        }).trim();
      } catch (e) {
        result.warnings.push(`读取 codex.exe 版本失败: ${e.message}`);
      }
    } else {
      result.errors.push(`未找到内置后端可执行文件: ${codexExe}`);
    }

    if (!result.invokeInDesktopPackageAvailable) {
      result.errors.push('系统缺少官方命令 Invoke-CommandInDesktopPackage。');
    }

    // Check known baseline version drift (warning only, non-blocking)
    if (result.version && !result.version.startsWith('26.')) {
      result.warnings.push(`检测到 Codex Desktop 主版本变化 (${result.version})，建议确认 CODEX_APP_SERVER_WS_URL 环境变量仍有效。`);
    }

    result.ok = result.errors.length === 0;
    return result;
  } catch (err) {
    result.errors.push(`检测 Codex Desktop 安装失败: ${err.message}`);
    return result;
  }
}

export function findRunningCodexDesktop() {
  if (process.platform !== 'win32') return [];
  try {
    const raw = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-Process -Name "ChatGPT","codex" -ErrorAction SilentlyContinue | Select-Object Name,Id,MainWindowTitle | ConvertTo-Json -Compress',
      ],
      { encoding: 'utf8', timeout: 5000 }
    ).trim();
    if (!raw) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [data];
  } catch {
    return [];
  }
}
