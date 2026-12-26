# План работ и критерии готовности

Статус: `[ ]` не завершено, `[~]` выполняется, `[x]` завершено с подтверждённым результатом. Требования не считаются выполненными по наличию макета или заглушки; аудиофункции требуют реальной передачи и обработки звука.

## 1. Переносимая архитектура и подтверждение Termux — `[~]`

- [x] Создать архитектурный план, в котором Android, браузер, внешние источники и сервер используют совместимые протоколы; зафиксировать границы репозиториев: `Multi-source-radio` — сервер, `Multi-source-radio-app` — Android, `Multi-source-radio-site` — сайт на Vercel.
- [x] Учитывать требование не использовать Vercel Serverless Functions как постоянно работающий аудиосервер.
- [x] Добавлен `packages/audio-codec`: raw Opus encode/decode на WASM без native build step; 6 unit-тестов проходят на Node.js/Linux. Отдельный реальный Termux-прогон полного набора ниже подтверждает запуск текущего codec/mixer/media-path тестового стека, но не production backend.
- [x] До выбора медиасервера на физическом Android ARM64/Termux выполнен `deploy/termux/check-candidate.sh`: Android SDK 37, Node.js 26.4.0 arm64, Termux pnpm 12.26.0; frozen install, 33 теста (6 codec, 9 audio-core, 18 audio-service, включая два WebRTC loopback e2e) и typecheck прошли. Подтверждён только запуск экспериментального `werift`/`libopus-wasm` media path и тестового toolchain.
- [~] Self-hosted backend v1 и Linux Icecast deployment реализованы; добавлен `deploy/termux/install.sh`, который устанавливает Termux Icecast, выполняет полный test/typecheck и реальный Icecast listener/mixer test, генерирует конфигурацию и печатает LAN URL. Официальный Termux ARM64 пакет `icecast` существует, но новый installer и Icecast 2.5.0 ещё не запускались на физическом устройстве; подтверждённой Termux production compatibility пока нет.
- [~] Один backend и протоколы должны запускаться как в актуальном Termux на Android ARM64, так и на обычном Linux/VPS; backend и Linux Icecast проверены, новый Termux runtime installer ещё ожидает физического прогона, а Android/browser client interoperability не подтверждена.
- [x] Спроектирован сетевой доступ по локальному IP/Wi-Fi; для интернета за NAT/CGNAT не предполагается публичный IP, а предусмотрен TURN relay или исходящий туннель. TURN/туннель и внешняя доступность ещё не реализованы и не проверены.
- [~] Добавлены Termux команды install/start/stop/restart/status/logs/url, безопасная генерация секретов, loopback API и отдельный Icecast listener на текущем приватном LAN IP; проверка длительной работы, Termux:Boot, WakeLock, профилей качества и Android background lifecycle ещё не выполнена.

## 2. Центральный сервер, каналы и серверный микшер — `[~]`

- [x] Реализован независимый PCM mixer core в `packages/audio-core`: очереди источников, отдельные gain/mute, mono/stereo и sample-rate conversion, ограничение очередей, суммирование, peak limiter и счётчики underrun/clip; 9 unit-тестов проходят. Этот модуль сам по себе не является сетевым аудиосервером; тесты core также прошли в полном candidate check на Android/Termux, но это не подтверждает production backend или client/network interoperability.
- [x] Добавлен экспериментальный RTP↔PCM bridge в `services/audio`: `werift` audio track → per-source RTP jitter/reorder buffer → Opus decoder → 20 ms PCM frames → общий mixer → Opus encoder → RTP для каждого output track. Девять unit-тестов на in-memory `MediaStreamTrack` покрывают mix, codec round-trip, payload types, scheduler lifecycle и ошибки.
- [x] Добавлены семь детерминированных тестов `RtpJitterBuffer` для startup priming, reorder, bounded/immediate loss declaration, sequence wrap, дублей, поздних пакетов и жёсткого лимита очереди. Отдельный bridge-тест проверяет timestamp-gap PLC, а codec и bridge-тесты — переменные Opus frame sizes и PLC 10/40 ms; PLC ограничен 500 ms на один разрыв.
- [x] Проверен локальный loopback «source → server mixer → listener» через четыре согласованные `RTCPeerConnection` и реальные ICE/DTLS/SRTP media connections на Node/Linux; source непрерывно отправляет кадры, а `start()` выдаёт несколько последовательных mix RTP-пакетов listener-у.
- [x] Расширен локальный WebRTC loopback: тестовый ingress-hook детерминированно переставляет один RTP-пакет и пропускает следующий; проверены reorder/loss counters и 960 PLC samples, пять последовательных e2e-запусков прошли. Это не эмуляция потерь или перестановки внутри сети.
- [ ] Повторить interoperability-тест с браузером и через внешнюю сеть/NAT; отдельно проверить сетевые потери/перестановки, TURN и повторное подключение — текущий impairment hook находится на bridge ingress.
- [ ] Добавить Opus in-band FEC и адаптивную оценку jitter delay; текущий фиксированный буфер не использует RTCP jitter feedback и ещё требует внешнего interop-тестирования.
- [x] Экспериментальный server-side audio bridge принимает два независимых WebRTC RTP-источника одновременно и суммирует их в один listener-поток; шестипировый loopback декодирует один общий кадр и проверяет присутствие в нём обоих исходных тонов, пять целевых повторных запусков прошли. Это подтверждает transport/mix слой; server API v1 path отдельно проверен в integration test ниже, но user auth, external interop и production deployment остаются незавершёнными.
- [x] `OpusRtpMixer` выдаёт копию каждого смешанного PCM-кадра в независимый output callback; добавлены per-source gain/mute controls и проверка mute/callback тестом. Это callback boundary, а не сетевой API управления источником.
- [x] Добавлен experimental Ogg Opus source output: кодирование 48 kHz stereo, `OpusHead`/`OpusTags`, Ogg CRC/granule positions, Icecast SOURCE client с ограничением очереди и настраиваемым bitrate. Live-тест 2026-12-03 подключил mount к локальному Ubuntu Icecast 2.4.4 с source authentication; listener GET получил Ogg headers и Opus packet, который успешно декодировался в 20 ms stereo frame, также подтверждён активный mount через stats API. Это подтверждает только loopback на Icecast 2.4.4; другие версии, TLS deployment и Termux Icecast пока не проверялись; HTTP `SOURCE` deprecated.
- [x] Добавлен `AudioChannelRuntime`, который связывает один экспериментальный mixer scheduler с одной Icecast source connection и ограниченным набором независимых input tracks. Тест проверяет общий mount, per-source gain API и продолжение scheduler после удаления одного источника; глобальная изоляция каналов и выдача токенов находятся в `AudioChannelRegistry` ниже.
- [x] Добавлен внутренний `AudioChannelRegistry`: запускает независимые channel runtimes, запрещает повторное назначение Icecast host/port/mountpoint, ограничивает количество зарезервированных/активных источников, выдаёт короткоживущие одноразовые source tokens (в памяти хранится только SHA-256 hash), поддерживает отзыв неиспользованных токенов, source metadata, per-source gain/mute и cleanup при остановке/конце track. Unit-тесты проверяют изоляцию, одноразовость/expiry/revoke токенов и независимость gain. Token issuance/revocation подключены к HTTP API v1 ниже; registry остаётся in-memory и не обеспечивает аккаунтную авторизацию или persistence.
- [x] Добавлен `AudioBackendServer` с HTTP API v1, admin bearer auth (timing-safe comparison), allowlisted browser Origins и WebSocket signaling. Source token приходит первым text JSON сообщением, не через URL; далее клиент отправляет один завершённый Opus/48 kHz SDP offer без trickle ICE. Сервер создаёт WebRTC receiver peer, подключает одну source audio track в mixer и выдаёт SDP answer. Неаутентифицированные admin операции запрещены; server binds loopback by default; payload/SDP/connection bounds заданы. Спецификация: `docs/audio-backend-api-v1.md`. Это internal trusted-admin API, а не user/account authorization.
- [x] Linux sandbox integration tests проходят реальный путь `HTTP token issue → WebSocket source auth → werift SDP/ICE/DTLS/SRTP → AudioChannelRuntime/PCM mixer → Ogg Opus publisher → mock Icecast SOURCE`. Проверены disconnect cleanup и специально воспроизведённая гонка close во время async track attach; HTTP per-source gain/mute/remove и token revoke тоже покрыты. Это local Linux loopback test с mock Icecast, не браузер/Android, deployed Icecast или внешний network test.
- [x] Добавлен запускаемый `server-main.ts` с валидируемым non-secret JSON config, runtime Icecast/Admin secrets только через environment, прямым production start script и graceful SIGINT/SIGTERM cleanup. Для self-hosted setup добавлены Icecast XML renderer, секретный env-file generator, Linux systemd unit и инструкция: `deploy/icecast/README.md`. Icecast daemon работает как отдельная системная служба; backend подключается к локальному mountpoint и не подменяет Icecast.
- [x] На настоящем Ubuntu Icecast 2.4.4 выполнен и повторно проверен сквозной тест: production entrypoint запустил канал и опубликовал Ogg stream; затем два независимых WebRTC источника с тонами 440/880 Hz прошли через backend mixer, один listener скачал и декодировал общий Icecast stream, в одном кадре подтвердились оба тона; после отключения первого второй продолжил звучать. Запуск: `deploy/icecast/test-local-icecast.sh`. Это local Linux loopback, не Android/browser/external network test.
- [~] Для каждого источника поддерживаются уникальный ID, имя, тип (включая Android/browser mic и Soundboard), channel, token, connected status, индивидуальная server-side громкость/mute и disconnect. Пока нет device metadata, уровня активности/VU, user ACL и durable source records.
- [ ] Микшер предоставляет индивидуальное усиление/громкость, защиту от клиппинга, контроль пиков, одновременное воспроизведение нескольких звуков, обработку разных частот дискретизации/форматов, синхронизацию пакетов, потери пакетов и отключений, минимальную задержку.
- [ ] После сведения сервер формирует один общий выходной поток; все слушатели канала получают одинаковый mix, не подключаясь к каждому источнику отдельно.
- [ ] Разрешены несколько независимых каналов трансляции; у каждого свои источники, mixer, выходной поток, слушатели, настройки и права доступа. Источники не попадают в другой канал без специального разрешения.
- [ ] Потеря/отключение одного источника не прекращает остальные источники; соединения восстанавливаются автоматически и не допускают зависшего PTT.
- [~] Backend v1 подключает по WebRTC один Opus source track на signaling session, проверяет trusted admin/source tokens, запускается отдельным process entrypoint, управляет настроенными каналами и публикует один общий output на собственный Icecast daemon для каждого channel mountpoint. User accounts/permissions, persistent channel configuration, source reconnect, TURN credential service, trickle ICE, load/rate testing, external TLS/proxy deployment и Termux Icecast daemon support остаются непроверенными/не реализованными.

Проверка на Linux sandbox 2026-12-04: `pnpm test` — 54 passed и 2 gated tests skipped (audio-codec: 7 passed; audio-core: 9 passed; audio-service: 38 passed, 2 skipped); `pnpm typecheck`, `git diff --check`, Bash syntax checks и Python compile check прошли. Дополнительно `deploy/icecast/test-local-icecast.sh` повторно прошёл: production entrypoint стартовал и корректно завершился, а отдельный actual Icecast listener e2e свёл 440/880 Hz источники в общий кадр и подтвердил продолжение потока после отключения одного источника. После добавления server entrypoint физический Termux candidate test ещё не повторялся; браузер/Android/external NAT/TURN и production deployment не проверены.

## 3. Авторизация, права, данные и хранение аудио — `[ ]`

- [ ] Реализованы регистрация, авторизация и профили пользователей, публичные и приватные каналы, система прав и проверка доступа к каждому каналу.
- [ ] Токены устройств/источников защищены, могут быть отозваны; защищён API, ограничено количество подключений; используется HTTPS/WSS; секреты не находятся в клиентском коде.
- [ ] Хранилище учитывает пользователей, каналы, подключённые устройства, токены, настройки и метаданные Soundboard.
- [ ] Пользовательские аудиофайлы синхронизируются между клиентами; большие файлы не сохраняются в Vercel Functions или обычной реляционной базе данных.

## 4. Android-клиент и Push-to-Talk — `[ ]`

- [ ] Современное Kotlin/Jetpack Compose приложение с выбором канала, статусом соединения, большой кнопкой PTT, Soundboard, индикаторами микрофона/передачи, количеством источников, настройками и управлением источниками; экран удобен одной рукой.
- [ ] Захват микрофона начинается при удержании PTT, передаёт звук серверу и прекращается при отпускании.
- [ ] Начало передачи быстрое, задержка минимальная, остановка корректная; есть обработка потери сети и отсутствие зависшей передачи; состояние микрофона видно пользователю.
- [ ] Поддерживается назначаемая кнопка и фон через Foreground Service с постоянным уведомлением во время фоновой передачи.
- [ ] Микрофон не передаёт звук без активации PTT.

## 5. Android Soundboard и несколько клиентов — `[ ]`

- [ ] Можно добавлять с телефона, удалять и переименовывать аудиофайлы; менять порядок, категории, названия, иконки и цвета кнопок; настраивать громкость каждого звука.
- [ ] Звук запускается нажатием; можно остановить конкретный звук; несколько звуков играют одновременно, без ограничения последовательным воспроизведением, пока пользователь продолжает говорить через микрофон.
- [ ] Каждый звук передаётся на сервер как отдельный аудиоисточник.
- [ ] Одновременно подключаются несколько Android-приложений, каждое с независимым ID, источниками, громкостью, отключением одного источника или клиента, отображением устройств, обработкой внезапного отключения и автоматическим восстановлением.
- [ ] Система не ограничивает эфир одним активным микрофоном.

## 6. Внешние источники и OBS — `[ ]`

- [ ] Поддерживается подключение OBS Studio, Windows/Linux компьютеров, других программ, внешних аудиосерверов и дополнительных устройств.
- [ ] Рассмотрены WebRTC, RTMP, FFmpeg и другие подходящие аудиопротоколы; RTMP/FFmpeg подключаются через рабочий ingest/bridge, а не только описываются в документации.
- [ ] Внешний источник имеет уникальный ID, название, токен, выбор канала, состояние, индикатор активности, настройку громкости и отключение.
- [ ] Есть документация реального подключения внешних источников; OBS работает одновременно с Android-клиентами и входит в общий микс.

## 7. Веб-сайт, прослушивание и Vercel — `[ ]`

- [ ] Адаптивный сайт на Vercel с главной страницей, списком каналов, названиями/статусами, числом активных источников и слушателей, возможностью открыть канал.
- [ ] `/listen` содержит браузерный плеер Play/Pause, громкость, название канала, LIVE/соединение, количество источников и состояние воспроизведения; работает в современных браузерах без установки программы.
- [ ] `/control` является полноценным аудиоклиентом, а не только административной страницей; адаптирован для компьютера, планшета и смартфона; дизайн един с Android.
- [ ] Vercel обслуживает сайт, интерфейсы, авторизацию, управление пользователями/каналами, настройки и лёгкий API; постоянная обработка/передача аудио не проходит через Serverless Functions.
- [ ] Поддерживаются адреса сайта, API, сигнализации и аудиосервера с собственным доменом; поток направлен между клиентами и аудиосервером.

## 8. Браузерный PTT, Soundboard и несколько окон — `[ ]`

- [ ] `/control` позволяет выбрать канал и устройство, видеть статус соединения, нажимать PTT, управлять громкостью, активными источниками, микрофоном, звуком и подключёнными устройствами.
- [ ] Браузер запрашивает разрешение микрофона; удержание мыши начинает передачу, отпускание останавливает её; работают сенсорное управление и назначаемая клавиша.
- [ ] Потеря фокуса страницы или соединения останавливает передачу; отображается индикатор микрофона; применяется WebRTC; без PTT микрофон не передаёт.
- [ ] Soundboard браузера поддерживает воспроизведение, добавление/удаление файлов, переименование, категории, сортировку, громкость, параллельные звуки и остановку отдельного звука; каждый звук — отдельный server source.
- [ ] Soundboard общий для Android и браузера: синхронизируются аудиофайлы, названия, иконки, категории, порядок, громкость и настройки панели.
- [ ] Несколько открытых окон браузера имеют независимые ID/источники и одновременно передают звук в общий микшер канала.

## 9. Управление источниками — `[ ]`

- [ ] Для каждого источника видны название, тип, устройство, статус соединения, активность и уровень громкости; источник можно отключить и изменить его громкость.
- [ ] Поддерживаются типы Android Microphone, Android Soundboard, Browser Microphone, Browser Soundboard, OBS и External Audio.
- [ ] Управление одним источником не отключает остальные источники того же устройства.

## 10. Установка, эксплуатация и интеграционное завершение — `[ ]`

- [ ] Termux-пользователь может установить Termux, скачать проект, запустить `./install.sh`, дождаться зависимостей, настроить и запустить сервер; нет обязательной зависимости от VPS, Docker или отдельного Linux-сервера.
- [ ] Скрипты `./install.sh`, `./start.sh`, `./stop.sh`, `./restart.sh`, `./status.sh`, `./logs.sh`, `./update.sh` устанавливают и управляют реальным backend/audio server.
- [ ] На Linux/VPS запускается тот же backend и протоколы, что и в Termux.
- [ ] Проверены сценарии: три Android-клиента (голос, Soundboard, голос+Soundboard); OBS вместе с Android; браузерный `/control` с микрофоном и несколькими звуками; два телефона+браузер+внешний источник+несколько звуков; длительная Termux-работа и восстановление после потери сети; отключение одного клиента без остановки других; доступ извне через настроенный домен.
- [ ] Все источники одновременно слышны в общем миксе; отключение одного клиента не останавливает эфир.
- [ ] Пройдены тесты нагрузки/задержки/устойчивости, разных типов клиентов, изоляции каналов и восстановления соединения.
