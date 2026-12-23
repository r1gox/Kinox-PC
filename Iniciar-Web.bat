@echo off
chcp 65001 >nul
title Kinox - modo navegador
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo No encuentro Node.js. Instala la version 22.12 o superior desde https://nodejs.org
  pause
  exit /b 1
)
start "" "http://127.0.0.1:8790"
node web\servidor.cjs
pause
