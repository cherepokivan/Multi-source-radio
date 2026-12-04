# Собственный Icecast и серверный микшер

Icecast теперь рассматривается как **собственный daemon распространения радио**, а не только как адрес удалённого стороннего сервера. На одной машине работают два отдельных процесса: `icecast2` принимает готовый канал и отдаёт его слушателям; Node audio backend принимает независимые WebRTC-источники, сводит их на сервере и публикует ровно один Ogg Opus поток на mountpoint канала. Icecast не суммирует входы и не заменяет mixer.

```text
Android / браузер / ingest
       └── отдельный WebRTC source на каждый голос/звук
              └── audio backend: decode → per-source gain/mute → PCM mix/limiter → Opus/Ogg
                     └── loopback SOURCE connection → локальный Icecast2 daemon
                            └── http(s)://<домен>:8000/<mountpoint> → все слушатели
```

Для каждого канала задайте свой `channelId` и уникальный `mountpoint`; его собственный runtime и микшер публикуют один общий поток. Icecast раздаёт listener-ам именно этот mountpoint. Пароль source нужен только двум серверным процессам и никогда не отправляется Android/browser.

## Ubuntu/Linux: настройка

Проверенная среда проекта: Ubuntu 24.04.5, Icecast 2.4.4. Установите штатный пакет Icecast и Python 3; Node.js 22+ и pnpm нужны для backend:

```bash
sudo apt-get update
sudo apt-get install -y icecast2 python3
```

Создайте системную учётную запись, каталог конфигурации и секретный env-файл вне репозитория. Генератор использует OpenSSL CSPRNG, не печатает значения и отказывается перезаписать существующий файл:

```bash
sudo useradd --system --home-dir /var/lib/multi-source-radio --create-home --shell /usr/sbin/nologin radio
sudo install -d -o root -g radio -m 0750 /etc/multi-source-radio
sudo ./deploy/icecast/create-secrets.sh /etc/multi-source-radio/stack.env
```

Файл имеет mode `0640`, владелец `root:radio`: только root и service account могут его читать. Source-пароль одинаков для локального Icecast source и backend; admin, relay и backend API secrets генерируются отдельно. Не сохраняйте заполненный env-файл или сгенерированный Icecast XML в Git.

Сгенерируйте конфигурацию Icecast из того же env-файла. Renderer экранирует XML-значения, требует длинные пароли, не печатает их и создаёт output с mode `0600`:

```bash
sudo install -d -o root -g radio -m 0750 /etc/multi-source-radio
sudo chown root:radio /etc/multi-source-radio/stack.env
sudo chmod 0640 /etc/multi-source-radio/stack.env
sudo python3 deploy/icecast/render-config.py \
  --env-file /etc/multi-source-radio/stack.env /tmp/multi-source-radio-icecast.xml
sudo chown icecast2:icecast /tmp/multi-source-radio-icecast.xml
sudo chmod 0640 /tmp/multi-source-radio-icecast.xml
sudo install -o icecast2 -g icecast -m 0640 \
  /tmp/multi-source-radio-icecast.xml /etc/icecast2/icecast.xml
sudo rm -f /tmp/multi-source-radio-icecast.xml
```

На дистрибутивах с другими именами пользователя/группы Icecast измените `chown`; на Termux и нестандартных Linux-дистрибутивах также задайте фактические `ICECAST_BASE_DIR`, `ICECAST_WEB_ROOT`, `ICECAST_ADMIN_ROOT` и `ICECAST_LOG_DIR`. Renderer намеренно завершается ошибкой, если каталог логов/веб-контента отсутствует или недоступен.

Скопируйте non-secret пример и настройте канал(ы):

```bash
sudo cp deploy/icecast/audio-server.example.json /etc/multi-source-radio/audio-server.json
sudo chown root:radio /etc/multi-source-radio/audio-server.json
sudo chmod 0640 /etc/multi-source-radio/audio-server.json
```

В этом JSON указываются адрес/порт Icecast, адрес/порт API, названия каналов, mountpoint, bitrate и лимит источников. Icecast и backend должны совпадать по source password из env-файла. В JSON запрещены поля с паролями/токенами. Чтобы слушать из локальной сети или из интернета, Icecast надо намеренно открыть через firewall или TLS reverse proxy; default `127.0.0.1` не публикует сервис наружу. Не выставляйте незашифрованные Icecast admin/source endpoints в недоверенную сеть. API остаётся на loopback и должен вызываться только доверенным control backend.

Установите зависимости проекта и включите Icecast:

```bash
sudo systemctl enable --now icecast2
```

Установите unit audio backend из `deploy/icecast/multi-source-radio-audio.service`, изменив `WorkingDirectory` на путь checkout, если он отличается от `/opt/multi-source-radio`:

```bash
sudo cp deploy/icecast/multi-source-radio-audio.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now multi-source-radio-audio
sudo systemctl status icecast2 multi-source-radio-audio
```

Установите production workspace dependencies в checkout: в частности runtime dependency `tsx` должна присутствовать в `services/audio/node_modules`. Unit напрямую запускает этот `tsx` executable и требует Node.js в `PATH`. Audio backend по умолчанию слушает только `127.0.0.1:8787`; он открывает по одному Icecast SOURCE connection для каждого channel mountpoint. Метрики/управление источниками через admin API — только trusted server-to-server.

## URL для слушателей

Для примера выше общий поток будет доступен по адресу:

```text
http://<icecast-host>:8000/main.opus
```

Для браузеров, которым требуется HTTPS, настройте TLS reverse proxy и используйте `https://<домен>/<mountpoint>`. Учитывайте autoplay policy браузера. Если есть несколько каналов, каждый имеет свой mountpoint, например `/main.opus` и `/backup.opus`; это не отдельный mount на пользователя, а отдельный broadcast channel.

## Реальная проверка

На Linux, где установлен `icecast2`, команда ниже создаёт временный локальный Icecast daemon с временными секретами, запускает его только на `127.0.0.1`, подключает два независимых WebRTC source (440 Hz и 880 Hz) через реальный `AudioBackendServer` и channel mixer, читает публичный mount как listener, декодирует полученные Ogg Opus frames и проверяет, что оба тона есть в одном общем кадре. Затем она отключает один источник и проверяет, что второй продолжает звучать. Тест временный daemon останавливает и удаляет его конфиг/логи:

```bash
./deploy/icecast/test-local-icecast.sh
```

Тест отдельно подтверждает на локальном Icecast `admin/stats.xml`, что mount активен. Это loopback-проверка реального Icecast binary, не браузерная/Android interoperability, не внешний NAT/TURN и не production TLS/firewall/load test. Для ручного запуска самого теста требуется передать `ICECAST_TEST_HOST`, `ICECAST_TEST_PORT`, `ICECAST_TEST_SOURCE_PASSWORD` и `ICECAST_TEST_ADMIN_PASSWORD` в `pnpm --filter @multi-source-radio/audio-service test:icecast:live`.

## Текущие ограничения

Входные пользовательские источники пока принимаются по экспериментальному WebRTC API v1. Нет автоматического переподключения publisher при отказе Icecast или клиента, user/account ACL, хранения конфигурации в базе, TURN provisioning и внешнего network test. Icecast 2.4.4 проверен на Linux; Termux ARM64 не проверял установку или сборку Icecast daemon, его старт/остановку и фоновой lifecycle, поэтому совместимость Termux не заявляется. Адаптер publisher использует Icecast `SOURCE` — legacy/deprecated method; его совместимость с новыми версиями Icecast проверяется отдельно перед обновлением.
