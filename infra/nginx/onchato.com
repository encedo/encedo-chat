
# Relay: TE limity są jedyną ochroną przeciwzalewową. GossipSub ma scoring po IP
# wyłączony (IPColocationFactorWeight: 0 w relay/relay.mjs — za proxy każdy klient
# przychodzi ze 127.0.0.1, więc kara liczyła wszystkich jako jeden adres), czyli
# obrona MUSI stać tu, na brzegu, gdzie realny adres jeszcze istnieje.
# Limit dotyczy handshake'u HTTP — ustanowiony WebSocket żyje poza limit_req.
limit_conn_zone $binary_remote_addr zone=relay_conn:10m;
limit_req_zone  $binary_remote_addr zone=relay_req:10m rate=10r/s;

# Magazyn plików (/f -> Kubo). Te drzwi MUSZĄ być otwarte bez uwierzytelnienia:
# aplikacja przeglądarkowa nie ma sekretu, którego nie byłoby w bundlu, więc
# jedyną obroną jest tempo. Mierzone 2026-09-10: POST /f przyjmuje plik od
# każdego z internetu i zwraca CID.
#
# Wysyłka: człowiek wysyła plik co kilka sekund, skrypt tysiąc razy na minutę.
# 20 r/min z burstem 20 puszcza wrzucenie dwudziestu zdjęć naraz (i biuro za
# jednym NAT-em), a potem schodzi do jednego na trzy sekundy. Do tego limit
# RÓWNOCZESNYCH wysyłek, bo samo tempo żądań nie ogranicza pasma przy 128 MB
# na plik.
limit_req_zone  $binary_remote_addr zone=fput_req:10m  rate=20r/m;
limit_conn_zone $binary_remote_addr zone=fput_conn:10m;
# Pobranie: otwarcie pokoju pełnego obrazków to seria żądań w jednej chwili,
# więc burst jest hojny, a tempo i tak odcina zalew.
limit_req_zone  $binary_remote_addr zone=fget_req:10m  rate=120r/m;
limit_conn_zone $binary_remote_addr zone=fget_conn:10m;
# 503 znaczy "serwer padł" i tak jest czytane; 429 mówi prawdę: za szybko.
limit_req_status  429;
limit_conn_status 429;

# Feedback: formularz z aplikacji (infra/feedback). Człowiek pisze jedno
# zgłoszenie na kilka minut — 1 r/s z burstem 5 puszcza każde uczciwe użycie
# i zatrzymuje skrypt, zanim napełni plik.
limit_req_zone  $binary_remote_addr zone=fb_req:10m rate=1r/s;
# /ring (infra/ring): a person presses a bell, at most once per contact per
# 120 s; 10/min per address is far above any honest caller.
limit_req_zone  $binary_remote_addr zone=ring_req:10m rate=10r/m;


# --- HTTP redirect: onchato.com + chat.encedo.com ---
server {
    listen 80;
    server_name onchato.com chat.encedo.com app.onchato.com;

    # ── NOWE: wyzwanie ACME MUSI dostać odpowiedź przed przekierowaniem ─────
    # "^~" wygrywa z regexami i z "location /", więc 301 niżej go nie zjada.
    # Bez tego walidacja webroot leci na HTTPS, tam try_files oddaje index.html
    # zamiast tokenu i certbot mówi tylko "unauthorized" — nic o przekierowaniu.
    # Zostaje na stałe: odnowienia i kolejne domeny nie wymagają wtedy, żeby
    # certbot edytował TEN plik (a edytowałby kopię na serwerze, którą i tak
    # nadpisujemy przez scp).
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
        default_type text/plain;
    }

    # Przekierowanie MUSI być w location, nie w serwerze. "return" na poziomie
    # serwera wykonuje się w fazie rewrite — ZANIM nginx wybierze location — więc
    # blok ACME wyżej nigdy nie dostawał szansy: 301 szedł pierwszy, CA leciało za
    # nim na HTTPS, a tam try_files oddawało index.html zamiast tokenu. Objaw:
    # "Invalid response" z treścią cudzej strony albo 404, i ani słowa o tym, że
    # wyzwanie w ogóle nie trafiło tam, gdzie leży.
    location / { return 301 https://$host$request_uri; }
}

# --- HTTPS: onchato.com — frontend statyczny (JEDYNY origin aplikacji) ---
# Certyfikat jest JEDEN (cert-name onchato.com), obejmuje też chat.encedo.com.
server {
    listen 443 ssl;
    server_name onchato.com;
    # Sanctions geoblock (GEOBLOKADA.md): 451 for the listed countries, every location below.
    include snippets/onchato-geoblock.conf;

    ssl_certificate     /etc/letsencrypt/live/onchato.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/onchato.com/privkey.pem;
    include snippets/onchato-tls.conf;

    root /opt/github/encedo-chat/impl/web/dist;
    index index.html;

    # ── NOWE: strona publiczna odpowiada na sam "/" ────────────────────────
    # Blok "= /" (dopasowanie dokładne) wygrywa z "location /" niżej, więc to
    # security.txt (RFC 9116): kontakt bezpieczeństwa, wersjonowany w
    # infra/well-known/security.txt. Alias, nie try_files w dist/ -- plik ma żyć
    # niezależnie od buildu webappki (dist/ jest czyszczony przy każdym deployu).
    location = /.well-known/security.txt {
        include snippets/onchato-hsts.conf;
        alias /opt/github/encedo-chat/infra/well-known/security.txt;
        default_type text/plain;
        add_header Cache-Control "max-age=86400";
    }

    # jedyne miejsce, które przestaje serwować aplikację. Nagłówki są POWTÓRZONE
    # świadomie: add_header nie dziedziczy się do bloku, który ma własne.
    location = / {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /landing.html =404;
    }

    # ── /how — strona "jak to działa", szczebel między landingiem a specyfikacją ──
    # Plik nazywa się how.html i landing linkuje do /how.html, więc ten blok jest
    # wygodą, nie wymogiem — obie ścieżki mają działać i obie tu są.
    #
    # Nagłówki POWTÓRZONE z tego samego powodu co w bloku "= /" wyżej:
    # add_header NIE dziedziczy się do bloku, który ma własne. Pominięcie ich
    # tutaj zabrałoby tej jednej stronie COOP/COEP, po cichu.
    #
    # Cache-Control jak przy landingu: nazwa pliku nie ma hasha, więc przeglądarka
    # musi pytać, czy się zmienił — inaczej czytelnik zostaje z wersją sprzed
    # wydania i nie ma jak się o tym dowiedzieć.
    location = /how {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /how.html =404;
    }
    location = /how.html {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /how.html =404;
    }

    # ── /privacy — polityka prywatności (po angielsku, jak landing), budowa jak /how ──
    location = /privacy {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /privacy.html =404;
    }
    location = /privacy.html {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /privacy.html =404;
    }

    # ── /terms — regulamin (po angielsku), budowa jak /privacy ──
    location = /terms {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /terms.html =404;
    }
    location = /terms.html {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /terms.html =404;
    }

    # ── NOWE: /chat/ ze slashem musi wrócić na /chat ───────────────────────
    # Bez tego bazą dokumentu staje się "/chat/", więc względne ścieżki bundla
    # celują w /chat/app.<hash>.bundle.js → try_files oddaje index.html jako
    # JavaScript i aplikacja nie wstaje. Objaw: biała strona, w konsoli błąd
    # składni w miejscu, gdzie jest HTML.
    location = /chat/ { return 301 https://app.onchato.com/$is_args$args; }

    # Cały build jednym plikiem — źródło dla publikacji na IPFS i dla kogoś,
    # kto chce hostować swoją kopię. Leży OBOK dist, nie w środku: plik w
    # katalogu wszedłby do jego CID-a i wynik `ipfs add -r` przestałby się
    # zgadzać z liczbą, którą podaje CI. Archiwum jest budowane deterministycznie
    # (posortowane, bez czasów i właścicieli), ale POWTARZALNE TYLKO NA TYM SAMYM
    # gzipie: 1.12 na hoście i 1.14 lokalnie dają paczki różniące się o bajt.
    # Porównuje się więc CID po rozpakowaniu, nie sumę z archiwum.
    #
    # Zaufania nie wymaga: po rozpakowaniu CID musi wyjść taki, jaki stoi w
    # notatkach wydania — podmieniona paczka jest po prostu inną liczbą.
    # Manifest wydania (ARCHITECTURE.md, Distribution): podpisany kluczem root
    # OFFLINE, serwowany spoza repozytorium (scripts/release-manifest.mjs ->
    # scp do /var/lib/onchato/release/). Aplikacja czyta go z app.onchato.com,
    # czyli z innego originu — stąd CORS i CORP. Bez cache: nowe wydanie ma
    # być widoczne od razu, a plik jest mały.
    location ^~ /release/ {
        include snippets/onchato-hsts.conf;
        alias /var/lib/onchato/release/;
        default_type application/json;
        add_header Access-Control-Allow-Origin  "*" always;
        add_header Cross-Origin-Resource-Policy "cross-origin" always;
        add_header Cache-Control "no-cache";
    }

    location = /chat/dist.tar.gz {
        include snippets/onchato-hsts.conf;
        alias /opt/github/encedo-chat/impl/web/dist.tar.gz;
        default_type application/gzip;
        add_header Cache-Control "no-cache";
    }

    location = /f {
        include snippets/onchato-hsts.conf;
        # CORS, bo paczka (Tauri/Android) NIE jest serwowana z tego origin.
        # Ładuje bundle z tauri://localhost, więc upload jest dla niej
        # cross-origin: bez tych nagłówków nginx odpowiada poprawnie, a
        # przeglądarka i tak odrzuca odpowiedź — w aplikacji wygląda to na
        # "wysyłanie plików nie działa". Web jest tu bez zmian: dla niego to
        # nadal ten sam origin i nagłówek jest nadmiarowy, nie szkodliwy.
        #
        # Preflight MUSI być przed limit_except i dlatego jest w "if": blok if
        # (moduł rewrite) wykonuje się przed fazą dostępu, więc OPTIONS wraca
        # 204 zanim limit_except zdąży odmówić. OPTIONS jest i tak dopisane do
        # limit_except — na wypadek, gdyby ktoś kiedyś ruszył ten "if".
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin  "*";
            add_header Access-Control-Allow-Methods "POST, OPTIONS";
            add_header Access-Control-Allow-Headers "content-type";
            add_header Access-Control-Max-Age       86400;
            return 204;
        }
        add_header Access-Control-Allow-Origin "*" always;

        limit_except POST OPTIONS { deny all; }
        limit_req  zone=fput_req burst=20 nodelay;
        limit_conn fput_conn 4;
        client_max_body_size 128m;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;

        # Upload nie idzie juz prosto do Kubo, tylko przez onchato-fput
        # (infra/fput/), ktory w locie dokleja osiem bajtow przed szyfrogramem.
        # Dostaje je KAZDY upload, takze cudzy, i nikt ich potem nie zdejmuje —
        # ani ten serwer, ani bramka. Dzieki temu magazyn nie oddaje niczego
        # 1:1, a Kubo typuje wgrana strone HTML jako octet-stream zamiast
        # text/html, wiec nie da sie jej nikomu podeslac jako strony.
        #
        # Stad znikly trzy rzeczy, ktore przenioslyby sie do serwisu: nazwa
        # wpisu w ksiedze zamiatacza (/ec/<epoch>-<unikat>), pin=false oraz
        # User-Agent — Kubo odrzuca naglowki zaczynajace sie od "Mozilla".
        #
        # `proxy_request_buffering off` wyzej NIE jest kosmetyka: bez niego
        # nginx zapisuje cale cialo do pliku tymczasowego, zanim serwis
        # zobaczy pierwszy bajt, i strumieniowanie po tamtej stronie przestaje
        # cokolwiek znaczyc.
        # Bez 1.1 nginx rozmawia z upstreamem po HTTP/1.0, ktore nie zna chunked
        # — a wtedy cialo bez Content-Length musialoby zostac zbuforowane, zeby
        # dlugosc dalo sie policzyc. Czyli plik na dysku, mimo wylaczonego
        # buforowania wyzej.
        proxy_http_version 1.1;
        proxy_pass http://127.0.0.1:9202;
    }

    # Pobieranie zostaje na nginxie, prosto z Kubo, i CELOWO nie zdejmuje
    # prefiksu: gdyby zdejmowalo, dowolny plik dalby sie wgrac i pobrac bajt w
    # bajt, czyli bylby to zwykly hosting z dodatkowym krokiem. Prefiks pomija
    # dopiero nasz klient przy deszyfrowaniu (impl/lib/fileenvelope.ts).
    location ~ ^/f/(?<cid>[A-Za-z0-9]+)$ {
        include snippets/onchato-hsts.conf;
        # Jak wyżej: pobranie pliku w paczce to żądanie z innego origin. GET bez
        # własnych nagłówków nie robi preflightu, ale odpowiedź i tak musi się
        # przedstawić, inaczej fetch dostaje błąd zamiast bajtów.
        add_header Access-Control-Allow-Origin  "*" always;
        # Strona web chodzi z COEP require-corp, a zasób z innego origin musi
        # sam pozwolić się wciągnąć — inaczej blokuje go izolacja, nie CORS.
        add_header Cross-Origin-Resource-Policy "cross-origin" always;

        # Upload jest otwarty dla swiata, wiec pod tym adresem moze wisiec CUDZY
        # plik — a adres jest NASZ. Aplikacja pobiera te bajty przez fetch i sama
        # je odszyfrowuje, wiec oba naglowki sa dla niej bez znaczenia; znacza
        # tylko dla kogos, komu podeslano taki link. Kubo oddaje dzis text/plain,
        # czyli bezpiecznie z przypadku, nie z konstrukcji: attachment przesadza,
        # ze przegladarka niczego nie wyrenderuje, a nosniff — ze nie zgadnie
        # typu wbrew deklaracji.
        add_header X-Content-Type-Options "nosniff" always;
        add_header Content-Disposition    "attachment" always;

        limit_except GET { deny all; }
        limit_req  zone=fget_req burst=60 nodelay;
        limit_conn fget_conn 8;
        proxy_method POST;
        proxy_set_header Origin     "";
        proxy_set_header Referer    "";
        proxy_set_header User-Agent "encedo-proxy";   # ← Kubo odrzuca UA zaczynające się od "Mozilla"
	proxy_ssl_server_name on;
        rewrite ^ /api/v0/cat?arg=$cid&offline=true break;
        proxy_pass https://rpc.ipfs.encedo.com;
    }

    location = /feedback {
        include snippets/onchato-hsts.conf;
        # Formularz „💬 Feedback” z aplikacji → infra/feedback/feedback.mjs
        # (127.0.0.1:9201, jedna linia JSONL na zgłoszenie). CORS z tego
        # samego powodu co /f: paczka (Tauri/Android) wysyła z tauri://localhost.
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin  "*";
            add_header Access-Control-Allow-Methods "POST, OPTIONS";
            add_header Access-Control-Allow-Headers "content-type";
            add_header Access-Control-Max-Age       86400;
            return 204;
        }
        add_header Access-Control-Allow-Origin "*" always;
        # The service sends its own copy; two headers = "*, *", which a browser
        # refuses as a CORS failure - the request is served and the app sees
        # a network error (rings that went out reported "cannot be reached").
        proxy_hide_header Access-Control-Allow-Origin;

        limit_except POST OPTIONS { deny all; }
        limit_req zone=fb_req burst=5 nodelay;      # per realne IP
        client_max_body_size 32k;                   # serwis tnie to samo

        # ŚWIADOMIE bez X-Real-IP / X-Forwarded-For: serwis nie ma poznać
        # adresu nadawcy, więc go nie dostaje. Adres zostaje tylko w access.log.
        proxy_set_header Origin  "";
        proxy_set_header Referer "";
        proxy_pass http://127.0.0.1:9201;
    }

    location = /ring {
        include snippets/onchato-hsts.conf;
        # Dzwonek (SPEC 7.6) → infra/ring/ring.mjs (127.0.0.1:9203): otwiera
        # przepustkę kluczem brokera i podaje notkę do FCM. Nie wie, kto dzwoni
        # ani do kogo; nic nie zapisuje. CORS jak /feedback (tauri://localhost).
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin  "*";
            add_header Access-Control-Allow-Methods "POST, OPTIONS";
            add_header Access-Control-Allow-Headers "content-type";
            add_header Access-Control-Max-Age       86400;
            return 204;
        }
        add_header Access-Control-Allow-Origin "*" always;
        # The service sends its own copy; two headers = "*, *", which a browser
        # refuses as a CORS failure - the request is served and the app sees
        # a network error (rings that went out reported "cannot be reached").
        proxy_hide_header Access-Control-Allow-Origin;

        limit_except POST OPTIONS { deny all; }
        limit_req zone=ring_req burst=5 nodelay;
        client_max_body_size 2k;                    # serwis tnie to samo

        # Bez logu dostępu i bez adresu klienta: przy dzwonku adres i godzina to
        # jedyne, co broker mógłby powiązać z tokenem telefonu.
        access_log off;
        proxy_set_header Origin  "";
        proxy_set_header Referer "";
        proxy_pass http://127.0.0.1:9203;
    }

    # zahashowane bundle: nazwa zmienia się z treścią → cache na zawsze
    location ~* \.bundle\.js$ {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    # ── /chat: aplikacja do 0.6.x, od 0.7.0 na app.onchato.com ──────────────
    # 301 i przeglądarka dokleja fragment ("#i=..." zaproszenia) do celu, bo
    # Location go nie zawiera — linki rozdane wcześniej i te z nieaktualnych
    # paczek dalej trafiają do aplikacji (app.ts LEGACY_PATH je rozpoznaje).
    # $is_args$args niesie ?debug=1 / ?light=0 — samo `return` je gubi.
    location = /chat { return 301 https://app.onchato.com/$is_args$args; }

    # index.html + reszta: zawsze rewaliduj → deploy łapany natychmiast
    location / {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ @landing;
    }

    # ── Zły adres wraca na stronę główną ───────────────────────────────────
    # Wcześniej KAŻDA nieistniejąca ścieżka dostawała index.html z kodem 200, co
    # jest cichą złą odpowiedzią: /how oddawało aplikację zamiast strony, dopóki
    # nie dostało własnego bloku, a /webrtc-test.html odpowiadało 200 jeszcze
    # długo po tym, jak plik zniknął z dysku przy budowaniu.
    #
    # 302, nie 301: 301 przeglądarka zapamiętuje na stałe, a adres, który dziś
    # jest pomyłką, jutro może być stroną — tak właśnie było z /how.
    #
    # Zahashowane bundle NIE trafiają tutaj: łapie je regex wyżej, który nie ma
    # try_files, więc brakujący plik daje czyste 404. To celowe — przekierowanie
    # żądania o JavaScript na stronę HTML wraca jako błąd składni w konsoli,
    # czyli dokładnie ta awaria, przed którą ostrzega blok /chat/ na górze.
    location @landing {
        return 302 /;
    }
}

# --- HTTPS: app.onchato.com — APLIKACJA, od 0.7.0 na własnym originie ---
# Klucze w localStorage nie dzielą originu z niczym: ani ze stroną główną,
# /how, /privacy, ani przede wszystkim z magazynem /f, który oddaje to, co
# wgrali obcy (decyzja 2026-10-06; fput i tak podaje to jako octet-stream, to
# druga warstwa). Sprawy bramki ipfs.encedo.com (aplikacja uruchamiana z IPFS)
# to NIE zamyka. /f i /feedback ZOSTAJĄ na onchato.com — aplikacja woła je
# między originami, jak paczki Tauri od zawsze (CORS i CORP są tam ustawione;
# COEP require-corp tutaj tego wymaga). Stary adres onchato.com/chat robi 301
# tutaj, a fragment "#i=" zaproszenia przeżywa przekierowanie.
server {
    listen 443 ssl;
    server_name app.onchato.com;
    # Sanctions geoblock (GEOBLOKADA.md): 451 for the listed countries, every location below.
    include snippets/onchato-geoblock.conf;

    ssl_certificate     /etc/letsencrypt/live/app.onchato.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/app.onchato.com/privkey.pem;
    include snippets/onchato-tls.conf;

    root /opt/github/encedo-chat/impl/web/dist;

    # Aplikacja stoi na "/" (CANONICAL_PATH w app.ts). Nagłówki powtórzone w
    # każdym bloku świadomie: add_header się nie dziedziczy.
    location = / {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /index.html =404;
    }

    location ~* \.bundle\.js$ {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    # Strony produktu mieszkają na onchato.com — tu ich nie podajemy, żeby
    # nie żyły na originie aplikacji.
    location = /landing.html { return 301 https://onchato.com/; }
    location ~ ^/how(\.html)?$ { return 301 https://onchato.com/how; }
    location ~ ^/privacy(\.html)?$ { return 301 https://onchato.com/privacy; }
    location ~ ^/terms(\.html)?$ { return 301 https://onchato.com/terms; }

    # Pozostałe pliki builda (ikony itp.); nieznany adres wraca do aplikacji.
    location / {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files $uri =404;
        error_page 404 = @app;
    }
    location @app { return 302 /; }
}

# --- HTTPS: chat.encedo.com — TYLKO landing, aplikacja stoi na onchato.com ---
# Dlaczego nie druga instancja czatu pod tą nazwą: localStorage jest per origin,
# więc profil software, kontakty lokalne, cache grup (§10, z emp_pub) i przypięte
# wiadomości byłyby OSOBNE dla każdej domeny — użytkownik, który raz wejdzie tu,
# a raz tam, widzi dwa różne światy i "traci" grupy. Do tego blokada "jedna
# tożsamość, jedna aktywna sesja" opiera się na localStorage, więc przez drugi
# origin nie widzi drugiej sesji. Linki zaproszeń i tak są kanoniczne
# (CANONICAL_ORIGIN = https://app.onchato.com), więc druga instancja nie byłaby
# spójna nawet sama ze sobą.
#
# Landing jest samowystarczalny (żadnych lokalnych assetów, tylko /chat i kotwice),
# więc ten blok jest krótki z natury, a nie przez przeoczenie. Nagłówki są
# powtórzone świadomie: add_header się nie dziedziczy.
server {
    listen 443 ssl;
    server_name chat.encedo.com;
    # Sanctions geoblock (GEOBLOKADA.md): 451 for the listed countries, every location below.
    include snippets/onchato-geoblock.conf;

    ssl_certificate     /etc/letsencrypt/live/onchato.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/onchato.com/privkey.pem;
    include snippets/onchato-tls.conf;

    root /opt/github/encedo-chat/impl/web/dist;

    location = / {
        include snippets/onchato-hsts.conf;
        add_header Cross-Origin-Opener-Policy   "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
        add_header Cache-Control "no-cache";
        try_files /landing.html =404;
    }

    # Wszystko poza landingiem — w tym /chat spod przycisku — idzie na kanoniczny
    # adres. Fragment "#i=" z zaproszenia przeżywa przekierowanie: przeglądarka
    # dokleja go do celu, bo Location go nie zawiera.
    location / { return 301 https://onchato.com$request_uri; }
}

# --- HTTP redirect: bs1.onchato.com ---
server {
    listen 80;
    server_name bs1.onchato.com;

    # Utwardzenie, nie naprawa awarii: ten certyfikat odnawia sie dzis wtyczka
    # nginx (authenticator = nginx), ktora sama wstawia sobie location na czas
    # wyzwania, wiec `return` na poziomie serwera mu nie przeszkadzal. Ale to
    # uzaleznia odnowienie od tego, ze certbot zdola wyedytowac plik, ktory my
    # i tak nadpisujemy przez scp - dokladnie ten argument stoi przy bloku
    # onchato.com wyzej. Stala lokalizacja usuwa te zaleznosc i przezyje
    # ewentualne przejscie na webroot.
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
        default_type text/plain;
    }
    location / { return 301 https://$host$request_uri; }
}

# --- HTTPS: bs1.onchato.com — libp2p relay ---
server {
    listen 443 ssl;
    server_name bs1.onchato.com;
    # Sanctions geoblock (GEOBLOKADA.md): 451 for the listed countries, every location below.
    include snippets/onchato-geoblock.conf;
    ssl_certificate /etc/letsencrypt/live/bs1.onchato.com/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/bs1.onchato.com/privkey.pem; # managed by Certbot
    include snippets/onchato-tls.conf;

    # WebSocket relay — bez COOP/COEP, to nie przeglądarka
    location /relay {
        proxy_pass         http://127.0.0.1:9001;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade    $http_upgrade;
        proxy_set_header   Connection "upgrade";
        proxy_set_header   Host       $host;
        # Czyta go WYŁĄCZNIE tryb DUMP relaya (relay/README § Dump) — do złączenia
        # "127.0.0.1:port" z realnym adresem. Bez DUMP nagłówek kończy w bibliotece
        # ws po handshake'u i relay nigdzie go nie zapisuje.
        proxy_set_header   X-Real-IP  $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        limit_conn relay_conn 50;                    # per realne IP
        limit_req  zone=relay_req burst=50 nodelay;
    }


    # health check — opcjonalnie
    location /health {
        include snippets/onchato-hsts.conf;
        return 200 "bs1 ok\n";
        add_header Content-Type text/plain;
        # Kotwica zegara (SPEC.md 5.4): aplikacja czyta Date z tej odpowiedzi
        # z innego originu, wiec naglowek musi byc wystawiony.
        add_header Access-Control-Allow-Origin "*" always;
        add_header Access-Control-Expose-Headers "Date" always;
    }

    # Reszta to aplikacja. Bez tego bs1.onchato.com w przegladarce pokazywal
    # strone powitalna nginx — gorzej niz 404, bo reklamuje serwer i wyglada
    # jak maszyna, ktorej nikt nie skonfigurowal. /relay i /health sa
    # osobnymi lokalizacjami i wygrywaja z ta. Ten sam ksztalt co catchall w
    # infra/nginx/relay-node.conf, ktory renderuja bs2 i bs3.
    location / { return 301 https://onchato.com$request_uri; }

}
