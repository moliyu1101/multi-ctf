@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === 安装 Muteki Hive 协同蜂群插件 (dsh-muteki-hive) ===
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
pause
