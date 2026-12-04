# План миграции на серверный микс и Icecast

Дата обновления: 4 декабря 2026 года. Это рабочий план по фактическому состоянию отдельных репозиториев; пункты не считаются выполненными до тестов соответствующего слоя.

## Что уже есть и что сохраняем

В `Multi-source-radio` уже есть PCM mixer с очередями источников, отдельным gain/mute, mono/stereo-конверсией, ограничением пиков и тестами. Экспериментальный `OpusRtpMixer` сохраняется как transport bridge. Добавлены `AudioChannelRuntime`, Ogg Opus/Icecast publisher и `AudioChannelRegistry`. Сверху реализован `AudioBackendServer`: ограниченный HTTP API v1 для trusted admin и WebSocket signaling v1 для короткоживущих одноразовых source tokens; завершённый SDP offer/answer создаёт отдельную WebRTC peer connection и подключает одну Opus audio track в mixer выбранного канала. Теперь есть исполняемый `server-main.ts` и Linux deployment assets для собственного Icecast 2 daemon: конфиг и source/admin secrets формируются вне репозитория, systemd запускает backend после Icecast. Два WebRTC источника и mix проверены до реального listener локального Ubuntu Icecast 2.4.4. Интернет-доступ, TLS proxy, browser/Android interop, TURN/NAT и Termux daemon ещё не проверены.

В `Multi-source-radio-app` работает существующая отправка микрофона прямо в Icecast. В актуальном коде приложения нет Soundboard, PTT или регулировки громкости. Нельзя выдавать эти функции за существующие или добавлять кнопки, не подключённые к реальной передаче. Приложение не должно выполнять сведение: в целевой архитектуре микрофон и каждый звук отправляются независимыми источниками серверу.

`Multi-source-radio-site` удалённо пуст: рабочее дерево не содержит сайта, а ветка `origin/main` отсутствует. Поэтому на сайте пока нельзя подтвердить сохранность `/control` или `/listen`; при отдельном этапе веб-клиент придётся создавать в правильном репозитории, не в серверном.

## Целевая граница

Android, браузер и ingest внешних программ отправляют отдельные аудиоисточники на постоянно работающий backend. На одном self-hosted серверном узле работают native Icecast daemon и audio backend: каждый канал имеет собственный mixer, который нормализует источники, применяет per-source gain/mute и limiter, а затем через одну loopback source connection публикует готовый master Ogg Opus output на один Icecast mountpoint канала. Слушатели получают готовый поток непосредственно от Icecast. Удаление или потеря источника не останавливает channel mixer и остальные источники; reconnect publisher после отказа Icecast пока не реализован.

Для Android/web целевой media path — WebRTC с серверной сигнализацией и отдельным source ID на микрофон и каждый Soundboard-звук. Наличие локальных WebRTC loopback-тестов пока не доказывает browser/Android interop или работу через NAT/TURN. Icecast source credentials остаются только в server-side XML/environment config и не передаются клиентам.

Для OBS нужен отдельный ingest/bridge. Не объявлять RTMP или FFmpeg поддержку готовой до рабочего адаптера и одновременного теста с WebRTC-источниками. Внешний доступ за NAT/CGNAT требует проверенного TURN или исходящего туннеля; публичный IP не предполагается.

## Порядок реализации

1. `[x]` Добавить изолированный Ogg Opus/Icecast source-output adapter и подключить его к смешанному PCM-кадру; проверить Ogg pages/source protocol и живой listener. На self-hosted Icecast 2.4.4 подтверждены вход и декодирование Ogg Opus.
2. `[~]` Обернуть mixer/publisher в channel runtime; реализовать metadata, gain/mute, versioned HTTP API и WebSocket signaling с короткоживущими source tokens; добавить реальный self-hosted Icecast daemon config, backend entrypoint и systemd example. Текущий API contract: `docs/audio-backend-api-v1.md`; deployment: `deploy/icecast/README.md`. Сквозной тест подтверждает два WebRTC source → один общий микс → настоящий Icecast listener. Остались user/account auth, permissions/persistence, TURN provisioning, trickle ICE/reconnect, production security/limits, browser/Android/external network tests и Termux Icecast проверка. Secret остаётся server-side.
3. Определить и зафиксировать версионируемый API/media contract. Подключать Android и web к нему только после серверного loopback. Реализовать PTT как включение/выключение передачи микрофонного source; Soundboard — отдельный source на каждый одновременно играющий звук, а не локальный микс.
4. Добавить отдельный OBS/external ingest bridge, затем сайт `/listen` и полноценный `/control` в `Multi-source-radio-site`.
5. `[~]` Linux self-hosted install/config generation, Node entrypoint и systemd example добавлены; временный локальный test daemon подтверждён на Ubuntu Icecast 2.4.4. Осталось проверить Linux/VPS production lifecycle (TLS, firewall, restart/reconnect, load) и выполнить отдельный actual daemon install/run test на Termux ARM64. Старый Termux candidate test подтверждает только исходный experimental media-path/toolchain; он не доказывает наличие или работу Icecast daemon.
6. Выполнить обязательные сценарии из `TODO.md` и вложенной спецификации: два телефона, Android+web, OBS+клиенты, параллельные sounds, общий Icecast mix, отказ одного источника, изоляция каналов, Termux и Linux. Отметить каждый результат отдельно, с указанием окружения.

## Техническая оговорка о публикации в Icecast

Icecast описывает source client как отдельный процесс, который отправляет уже закодированный stream, а сам Icecast ретранслирует его listener-ам. Icecast официально поддерживает Ogg Opus; для ongoing Ogg Opus stream требуется корректная упаковка raw Opus packets в Ogg pages по RFC 7845 [1–3].

У HTTP `PUT` есть ограничение совместимости: Icecast 2.4.1 прямо документирует отсутствие поддержки chunked transfer encoding. Поэтому бесконечный real-time request нельзя без проверки отправлять стандартным chunked `PUT`. Временный вариант для проверяемого Icecast 2.4.x — legacy `SOURCE` request без `Transfer-Encoding`; он deprecated в спецификации протокола, поэтому версия Icecast и реальный connect должны быть проверены, а будущая совместимость с удалением `SOURCE` не гарантируется [4–5]. Source credentials должны находиться только в backend и идти по защищённому TLS-соединению при передаче через недоверенную сеть.

## Источники

[1]: https://icecast.org/faq/ "Icecast FAQ: codecs, sources, and mountpoints"
[2]: https://icecast.org/docs/icecast-2.4.1/basic-setup.html "Icecast 2.4.1 Basic Setup"
[3]: https://www.rfc-editor.org/rfc/rfc7845.html "RFC 7845: Ogg Encapsulation for the Opus Audio Codec"
[4]: https://gist.github.com/niko/2a1d7b2d109ebe7f7ca2f860c3505ef0 "Icecast source protocol notes"
[5]: https://github.com/xiph/Icecast-Server/blob/master/NEWS "Icecast Server release notes"
[6]: https://www.icecast.org/docs/icecast-trunk/auth/ "Icecast source authentication"
