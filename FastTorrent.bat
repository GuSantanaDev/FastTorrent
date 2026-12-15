@echo off
chcp 65001 >nul
title FastTorrent
setlocal EnableExtensions
cd /d "%~dp0"

set "LINK=%~1"
if "%LINK%"=="" (
  echo.
  echo   ^+----------------------------------------------^+
  echo   ^|            FastTorrent  v1.0                 ^|
  echo   ^|     download de torrents em alta velocidade  ^|
  echo   ^+----------------------------------------------^+
  echo.
  set /p "LINK=Cole o link magnet ou arraste um arquivo .torrent aqui: "
)

if "%LINK%"=="" (
  echo Nenhum link informado.
  pause
  exit /b 1
)

node "%~dp0bin\fasttorrent.js" "%LINK%" --out "%~dp0downloads"
echo.
pause
