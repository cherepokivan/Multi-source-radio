# План миграции на серверный микс и Icecast

Дата: 3 декабря 2026 года. Это рабочий план по фактическому состоянию отдельных репозиториев; пункты не считаются выполненными до тестов соответствующего слоя.

## Что уже есть и что сохраняем

В `Multi-source-radio` уже есть PCM mixer с очередями источников, отдельным gain/mute, mono/stereo-конверсией, ограничением пиков и тестами. Также есть экспериментальный WebRTC/RTP→Opus→PCM→mix→Opus/RTP bridge. Он сохраняется как транспортный spike и совместимый код для последующей миграции; он не является готовым backend. В нём пока нет channel manager, signalling, авторизации, reconnect, API или Icecast output.

В `Multi-source-radio-app` работает существующая отправка микрофона прямо в Icecast. В актуальном коде приложения нет Soundboard, PTT или регулировки громкости. Нельзя выдавать эти функции за существующие или добавлять кнопки, не подключённые к реальной передаче. Приложение не должно выполнять сведение: в целевой архитектуре микрофон и каждый звук отправляются независимыми источниками серверу.

`Multi-source-radio-site` удалённо пуст: рабочее дерево не содержит сайта, а ветка `origin/main` отсутствует. Поэтому на сайте пока нельзя подтвердить сохранность `/control` или `/listen`; при отдельном этапе веб-клиент придётся создавать в правильном репозитории, не в серверном.

## Целевая граница

Android, браузер и ingest внешних программ отправляют отдельные аудиоисточники на постоянно работающий backend. На сервере каждый канал имеет собственный mixer. Он нормализует источники, применяет per-source gain/mute и limiter, затем один master output передаёт в один Icecast mountpoint этого канала. Слушатели получают готовый Icecast stream. Удаление или потеря источника не останавливает channel mixer и остальные источники.

Для Android/web целевой media path — WebRTC с серверной сигнализацией и отдельным source ID на микрофон и каждый Soundboard-звук. Наличие локальных WebRTC loopback-тестов пока не доказывает browser/Android interop или работу через NAT/TURN. Icecast source credentials остаются исключительно в backend-конфигурации.

Для OBS нужен отдельный ingest/bridge. Не объявлять RTMP или FFmpeg поддержку готовой до рабочего адаптера и одновременного теста с WebRTC-источниками. Внешний доступ за NAT/CGNAT требует проверенного TURN или исходящего туннеля; публичный IP не предполагается.

## Порядок реализации

1. Добавить изолированный Ogg Opus/Icecast source-output adapter и подключить его к уже существующему смешанному PCM-кадру. Сначала unit-тестировать Ogg pages и source protocol, затем интегрировать с локальным Icecast на Linux. Одна активная source connection и один mountpoint принадлежат одному каналу. Не менять существующие клиентские режимы до тестов.
2. Обернуть mixer и publisher в независимый runtime на канал; добавить source metadata, gain/mute API, ограничение числа источников и корректную очистку. Реализовать backend API и WebSocket signalling/control вместе с короткоживущими отзываемыми source tokens. Не передавать Icecast secret клиентам.
3. Определить и зафиксировать версионируемый API/media contract. Подключать Android и web к нему только после серверного loopback. Реализовать PTT как включение/выключение передачи микрофонного source; Soundboard — отдельный source на каждый одновременно играющий звук, а не локальный микс.
4. Добавить отдельный OBS/external ingest bridge, затем сайт `/listen` и полноценный `/control` в `Multi-source-radio-site`.
5. Добавить реальный deploy/lifecycle и сравнить Linux/VPS с Termux ARM64 на физическом устройстве. Предыдущий Termux-прогон подтверждает только выполнение исходного экспериментального media-path и его тестов; он не подтверждает Icecast в Termux, production backend или client interop.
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
