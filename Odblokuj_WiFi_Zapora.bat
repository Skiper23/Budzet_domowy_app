@echo off
chcp 65001 >nul
cd /d "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
  echo Prosba o uprawnienia administratora w celu dodania reguly Zapory Windows...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo ============================================================
echo   Odblokowanie portu Budzetu Domowego w Zaporze Windows
echo ============================================================
echo.
echo Usuwanie ewentualnej starej reguly...
netsh advfirewall firewall delete rule name="Budzet Domowy (domowe Wi-Fi)" >nul 2>&1

echo Dodawanie reguly TCP (porty 3456-3465) TYLKO dla sieci PRYWATNEJ...
netsh advfirewall firewall add rule name="Budzet Domowy (domowe Wi-Fi)" dir=in action=allow protocol=TCP localport=3456-3465 profile=private >nul

if errorlevel 1 (
  echo [BLAD] Nie udalo sie dodac reguly Zapory Windows.
) else (
  echo [OK] Porty 3456-3465 zostaly odblokowane w Zaporze Windows ^(tylko siec PRYWATNA^).
)

echo.
echo Aktualne profile sieci w systemie Windows:
powershell -NoProfile -Command "Get-NetConnectionProfile | Select-Object Name, InterfaceAlias, NetworkCategory | Format-Table -AutoSize"
echo.
echo [WAZNE] Jesli Twoja domowa siec ma kategorie "Public", Zapora nadal
echo         bedzie blokowac polaczenie z telefonu!
echo         Aby to zmienic: Ustawienia Windows -^> Siec i internet -^>
echo         Wi-Fi / Ethernet -^> ustaw "Typ profilu sieci" na "Siec prywatna".
echo.
pause
