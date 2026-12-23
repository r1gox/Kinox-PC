@echo off
chcp 65001 >nul
title Compilar Kinox a .exe
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] No se encontro Node.js. Instala la version 22.12 o superior desde https://nodejs.org y vuelve a ejecutar este archivo.
  pause & exit /b 1
)

echo Cerrando Kinox si esta abierto...
taskkill /f /im Kinox.exe >nul 2>nul
for %%F in (dist\Kinox_*_Portable.exe) do taskkill /f /im "%%~nxF" >nul 2>nul

if not exist "node_modules\electron-builder" (
  echo Instalando dependencias ^(la primera vez tarda y necesita internet^)...
  call npm install
  if errorlevel 1 ( echo [ERROR] Fallo npm install. & pause & exit /b 1 )
)

if exist dist rmdir /s /q dist
echo Compilando...
call npm run dist
if errorlevel 1 ( echo [ERROR] Fallo la compilacion. & pause & exit /b 1 )

if exist bin (
  echo Copiando la carpeta bin junto al .exe...
  xcopy /e /i /y /q bin dist\bin >nul
)
echo.
echo Listo. El .exe esta en la carpeta dist:
dir /b dist\*.exe
start "" explorer "%~dp0dist"
pause
