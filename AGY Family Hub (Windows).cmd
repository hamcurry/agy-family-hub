@echo off
rem AGY Family Hub - Windows setup (install / update / repair / uninstall)
chcp 65001 >nul
title AGY Family Hub
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\agy-setup.ps1" %*
exit /b %errorlevel%
