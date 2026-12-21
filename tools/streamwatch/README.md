# streamwatch: łapanie krótkich zacięć

Udaje odtwarzacz wideo bez bufora i grę online, 24 godziny na dobę. Działa w Speedteście na NAS-ie, a ten sam plik uruchomisz też na Macu (Python 3.9+, bez instalacji).

## Dlaczego Speedtest i NetLog mogły nic nie pokazać

- Wysyłają jeden mały ping na sekundę do każdego celu. Dziura krótsza niż sekunda często wypada między pingami.
- Speedtest otwiera incydent dopiero po dwóch kolejnych złych oknach po 10 s (np. strata ≥ 20%). Zacięcie na 2–3 s
  zostaje w surowych danych, ale nie staje się incydentem.
- NetLog zgłasza zawieszenie tylko wtedy, gdy przez 3 s milczy **router**. Problemu za routerem tak nie zgłosi.
- Test prędkości co kilkanaście minut pokazuje przepustowość w swoich 10 sekundach, a nie to, co dzieje się pomiędzy.

## Co mierzy

| Pomiar | Częstość | Udaje |
|---|---|---|
| 50 kB przez jedno połączenie HTTPS | co 1 s (400 kb/s, jak 240p) | wideo z zerowym buforem: segment dłuższy niż 1 s = zacięcie |
| małe pakiety UDP (STUN) do Cloudflare i Google | po 10 na sekundę | grę |
| ping do routera | 5 na sekundę | odcinek urządzenie–router |

Zła sekunda to spóźniony segment albo jednocześnie w obu celach UDP: strata ≥ 30% lub opóźnienie o ponad 80 ms
wyższe niż zwykle. Wykrywa to przerwy od ok. 0,6 s; krótsze tylko czasem. Złe sekundy są sklejane w jedno zdarzenie, które kończą 3 dobre sekundy.

## Na NAS-ie: panel Speedtest

1. Zaktualizuj Speedtest do wersji z widokiem **Zacięcia**.
2. Wpisz adres routera w Ustawienia → Cele (`gateway_host`). Bez niego nie da się odróżnić sieci domowej od operatora.
3. Włącz pomiar w widoku **Zacięcia** albo przyciskiem na ekranie **Przegląd**. Pierwsze wyniki są po kilku sekundach.
4. Gdy coś się zatnie, kliknij **Teraz się zacięło** u góry panelu, choćby z telefonu. Panel pokaże, czy NAS też to widział.

Zdarzenia w trakcie własnego testu prędkości są oznaczone i niewliczane, bo test sam zapycha łącze.
Zapis: `<DATA_DIR>/streamwatch`.

## Na Macu, w tym samym czasie

NAS po kablu nie widzi problemów Wi-Fi. Ten sam pomiar na Macu, z głównego katalogu repozytorium
(`caffeinate` nie pozwala Macowi zasnąć, Ctrl+C kończy, **Enter** = „teraz mi się zacięło”):

```bash
caffeinate -i python3 app/speedtest_app/streamwatch.py
```

**Windows:** `python app\speedtest_app\streamwatch.py --router 192.168.x.1` z terminala administratora
(wymaga tego ping do routera).

## Wyniki

```bash
python3 app/speedtest_app/streamwatch.py --report                       # ostatnie 24 h
python3 app/speedtest_app/streamwatch.py --report ~/streamwatch ./nas   # Mac i skopiowany katalog z NAS-a
```

| Wynik | Co to znaczy |
|---|---|
| `Wi-Fi/LAN` | router też gubił pakiety: problem między urządzeniem a routerem |
| `za routerem` | router odpowiadał, internet nie: port WAN, operator albo łącze zapchane przez kogoś w domu |
| `tylko strumień` | UDP działało, pobieranie nie: serwer strumienia, straty TCP albo za mała przepustowość |
| zdarzenie na Macu, `tylko tutaj` | Wi-Fi lub sam Mac |
| zdarzenie na Macu i na NAS-ie | router lub łącze, nie Wi-Fi |
| Twoje zgłoszenie, pomiar nic nie widział | szukaj w oglądającym urządzeniu, jego Wi-Fi albo w serwisie |

Zapis na Macu: `~/streamwatch/sekundy-DATA.csv` (każda sekunda, 14 dni) i `zdarzenia.jsonl` (90 dni).

## Ograniczenia

- Mierzy drogę **urządzenia, na którym działa**. Problemu z Wi-Fi telewizora czy konsoli Mac nie zobaczy.
- Zużywa ok. 4,3 GB na dobę. Na łączu z limitem danych zmniejsz `--kbps`.
- Niska rozdzielczość łapie przerwy i skoki opóźnienia, ale nie spadek prędkości np. ze 100 do 10 Mb/s, który
  zatnie 4K. Na czas oglądania można dać `--kbps 5000` (ok. 54 GB na dobę, więc nie na stałe).
- Źródła to publiczny test Cloudflare i plik testowy OVH, bez gwarancji. Przy odmowie (np. HTTP 429) narzędzie
  przechodzi na drugie źródło i nie liczy tego jako zacięcia. Własne źródło: `--url`.
- Luka w pomiarach powyżej 5 s jest zapisywana jako przerwa (uśpienie), a nie awaria.

Testy: `cd app && ../.venv/bin/python -m pytest -q tests/test_streamwatch.py tests/test_stream_monitor.py`
