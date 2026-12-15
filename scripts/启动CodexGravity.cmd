@echo off
title CodexGravity 远程控制网关
echo ========================================================
echo   CodexGravity Windows 正式网关 - 一键联动启动
echo   提示: 启动前请确认原有的 Codex 窗口已关闭。
echo ========================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-codexgravity.ps1" %*
echo.
echo 程序已退出，按任意键关闭窗口...
pause >nul
