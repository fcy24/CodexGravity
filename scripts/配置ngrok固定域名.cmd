@echo off
title CodexGravity - 配置 ngrok 免费固定域名
echo ========================================================
echo   CodexGravity - 配置 ngrok 免费固定域名
echo   说明: 域名与 Authtoken 仅保存在本机 %%LOCALAPPDATA%%\CodexGravity
echo ========================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-codexgravity.ps1" --setup-ngrok
echo.
pause
