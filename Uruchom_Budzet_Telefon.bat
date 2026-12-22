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

echo Uruchamianie aplikacji Budzet Domowy w trybie domowego Wi-Fi (LAN)...
echo (Jesli masz otwarte okno Uruchom_Budzet.bat, zamknij je najpierw.)
echo (Jesli telefon nie laczy sie po Wi-Fi, uruchom raz: Odblokuj_WiFi_Zapora.bat)
echo Po otwarciu wejdz w Ustawienia -^> Telefon (QR), aby zeskanowac kod QR.
node --no-warnings server.js --lan --open
if errorlevel 1 (
  echo.
  echo Wystapil blad podczas uruchamiania serwera.
  pause
)
