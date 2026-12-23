@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === 卸载 Muteki Hive 协同蜂群插件 (dsh-muteki-hive) ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"
echo.
pause
