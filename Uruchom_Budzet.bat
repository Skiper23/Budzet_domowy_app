@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [BLAD] Nie znaleziono Node.js w systemie.
  echo Zainstaluj Node.js v22+ ze strony nodejs.org i sprobuj ponownie.
  pause
  exit /b 1
)

echo Uruchamianie aplikacji Budzet Domowy (tryb lokalny 127.0.0.1)...
node --no-warnings server.js --open
if errorlevel 1 (
  echo.
  echo Wystapil blad podczas uruchamiania serwera.
  pause
)
