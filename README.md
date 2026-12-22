# Budżet Domowy (100% Lokalnie / Offline)

Lekka aplikacja do budżetu domowego, **FWN** oraz **portfela inwestycyjnego** bez chmury, bez kont i bez zewnętrznych zależności (`node_modules` nie jest wymagany).

## Jak uruchomić?
- **Tylko na komputerze (najbezpieczniej):** kliknij dwukrotnie `Uruchom_Budzet.bat` (adres `http://127.0.0.1:3456`).
- **Z dostępem z telefonu w domowym Wi-Fi:** kliknij dwukrotnie `Uruchom_Budzet_Telefon.bat`, a potem kliknij ikonę telefonu w aplikacji i zeskanuj kod QR.
- **Zakończenie pracy:** zamknij czarne okno konsoli (albo wciśnij `Ctrl+C`).

## Gdzie są moje dane?
- **Baza robocza SQLite:** `data\budzet.db` — odporna na czyszczenie historii przeglądarki.
- **Automatyczny backup Excel:** `backups\Budzet_auto_latest.xlsx` (odświeżany po zmianach) oraz kopie z datą po kliknięciu `Backup .xlsx`. Plik zawiera **5 arkuszy** (`Wydatki`, `Przychody`, `Budżet`, `Inwestycje`, `Stan Konta`) z prawdziwymi formułami (`SUMIFS`, `SUM`, `IF`).

## Jak zacząć na czysto?
Aplikacja startuje z przykładowymi danymi (Maj / Czerwiec 2026), żeby łatwo było przetestować wszystkie funkcje. Gdy będziesz gotowy, kliknij **„Wyczyść dane i zacznij od zera”** na żółtym pasku lub w **Ustawieniach (⚙) → Dane / Reset**. Wszystkie kategorie, limity planu i reguły autopodpowiedzi zostaną zachowane.

## Najważniejsze funkcje
1. **Wydatki:** szybkie dodawanie z podpowiedziami kategorii i FWN, **Rozbij paragon (Split)** (np. 100 zł → 75 zł JEDZENIE + 25 zł ROZRYWKA), przełącznik **Lista / Grupuj** oraz szablony stałych miesięcznych.
2. **Uniwersalny import CSV:** obsługuje wyciągi z różnych polskich banków (UTF-8 i Windows-1250), automatycznie wykrywa separator i kolumny, wyłapuje duplikaty i pozwala zapisywać własne profile banków.
3. **Budżet & FWN:** plan miesięczny `4 000 zł`, live wyliczanie `RÓŻNICA`, podziału nadwyżki (`50% FWN / 50% Inwestycje`), `SALDO FWN` oraz lista **Przelewy na koniec miesiąca** (ile przelać na lokatę FWN i ile zainwestować).
4. **Inwestycje:** podział na klasy aktywów ze wszystkimi 10 kolumnami rebalancingu (tryb tylko zakupów lub pełny kup/sprzedaj), wskaźniki zysku **miesięcznego, kwartalnego, rocznego (YTD) i od początku**, wykres SVG oraz historia snapshotów.
5. **Stan Konta:** konta i lokaty z oprocentowaniem rocznym (wyliczenie odsetek netto po podatku Belki 19%) oraz szybkie uzgodnienie salda z bankiem.

## Dostęp z telefonu spoza domu (opcjonalnie)
Nie wystawiaj portu na publiczny internet. Jeśli kiedyś będziesz chciał otworzyć budżet z telefonu poza domem, zainstaluj prywatny VPN typu **Tailscale** lub **WireGuard** na komputerze i telefonie.
