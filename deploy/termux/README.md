# Запуск сервера в Termux по локальной сети

## Статус проверки

В [официальном бинарном каталоге Termux](https://packages.termux.dev/apt/termux-main/pool/main/i/icecast/) доступен пакет `icecast` для ARM64 (на 26 декабря 2026 года — Icecast 2.5.0-1); рецепт сборки и зависимости опубликованы в [termux/termux-packages](https://github.com/termux/termux-packages/blob/master/packages/icecast/build.sh). Это подтверждает наличие пакета, **но не совместимость этого сервера с Android**. Для LAN-публикации Icecast использует несколько `listen-socket`/`bind-address` настроек по [официальной документации](https://www.icecast.org/docs/icecast-trunk/config_file/). Ранее на физическом Android ARM64/Termux прошли установка зависимостей, 33 теста и TypeScript typecheck; тот прогон не запускал новый production backend вместе с Icecast.

Новый `install.sh` проверяет Android ARM64, ставит runtime, выполняет suite/typecheck и отдельный live test с реальным Icecast: запуск daemon, production backend, публикация Ogg Opus, чтение listener и тест суммирования двух источников. До успешного выполнения этого сценария на физическом телефоне совместимость не подтверждена. Даже такой локальный прогон не заменяет открытие URL со второго устройства в той же Wi-Fi сети и не проверяет долгую работу/фоновые ограничения Android.

## Установка и первый запуск

Установите Termux из поддерживаемого источника и клонируйте **серверный** репозиторий в приватный `$HOME` Termux, не в `/sdcard`:

```sh
pkg update -y
pkg install -y git
cd "$HOME"
git clone https://github.com/cherepokivan/Multi-source-radio.git
cd Multi-source-radio
bash deploy/termux/install.sh
```

Installer автоматически устанавливает `nodejs-lts`, `pnpm`, `icecast`, Python и OpenSSL; устанавливает locked dependencies; запускает тесты и typecheck; проверяет реальный Icecast/backend; создаёт конфигурацию и случайные секреты; запускает оба процесса. Перед последним шагом подключите телефон к той Wi-Fi сети, из которой будут слушать радио. Если тесты или старт daemon/mount не пройдут, сценарий завершится ошибкой и не объявит сервер готовым.

Секретный файл, Icecast XML, non-secret JSON config и логи хранятся вне Git под `$HOME/.config/multi-source-radio` и `$HOME/.local/state/multi-source-radio`. Пароли и admin token генерируются OpenSSL CSPRNG; секретный env-файл и XML имеют права `0600`. Не публикуйте эти файлы и не передавайте source/admin credentials слушателям.

## Адрес аудиопотока

После успешного запуска installer напечатает URL вида:

```text
http://<LAN-IP-телефона>:8000/main.opus
```

Порт слушателей — `8000/TCP`; Icecast привязывается к loopback и одному найденному частному IP активного Wi-Fi/LAN интерфейса, а не ко всем сетевым интерфейсам. Backend подключается к Icecast через `127.0.0.1`. API на `127.0.0.1:8787` оставлен только на loopback и клиентам слушателя не нужен. Откройте напечатанный URL в совместимом с Ogg Opus плеере или в приложении, находясь в той же локальной сети. Маршрутизатору не нужны проброс порта или публичный IP. Если роутер изолирует Wi-Fi-клиентов, устройство слушателя не сможет подключиться.

Icecast служит listener-ам и admin routes на одном TCP-порту; административные операции требуют случайный пароль из закрытого `stack.env`. Source password и backend admin token остаются на телефоне и не встраиваются в URL потока. Не рассылайте конфигурационные файлы.

По умолчанию канал один: `main`, mount `/main.opus`, Opus/Ogg, 96 kbit/s. Пока нет подключённых источников, listener может получать тишину; входные источники подключаются отдельно к backend, а Icecast раздаёт их общий серверный микс. Не открывайте порт 8000 в интернет: это plain HTTP без TLS. Административный API backend не публикуется.

## Управление

Из корня checkout:

```sh
bash deploy/termux/server.sh status
bash deploy/termux/server.sh url
bash deploy/termux/server.sh logs
bash deploy/termux/server.sh logs --follow
bash deploy/termux/server.sh restart
bash deploy/termux/server.sh stop
bash deploy/termux/server.sh start
```

`url` повторно печатает LAN-адрес и mountpoint. После смены Wi-Fi сети выполните `restart`, чтобы сценарий определил новый адрес и обновил Icecast listen socket. Если порт занят, посмотрите `status`/`logs` и остановите конфликтующий процесс; не запускайте второй Icecast на том же порту.

## Фоновые ограничения Android и диагностика

Команды запускают процессы в фоне Termux, но Android может завершить их из-за энергосбережения, нехватки памяти, force-stop приложения или перезагрузки. Этот сценарий не устанавливает Termux:Boot и не обещает автоматический запуск после перезагрузки/устойчивость к Doze. При завершении приложения сначала вернитесь в Termux и проверьте `status`, затем используйте `start` или `restart`. Для проверки с другого устройства используйте полный URL из вывода installer; успешный self-test телефона сам по себе ещё не доказывает доступность из Wi-Fi клиента.

Если installer останавливается на live Icecast test, приложите его полный вывод и вывод `bash deploy/termux/server.sh logs`. Не обходите проверку и не делайте вывод о совместимости только по успешному запуску тестов JavaScript: Icecast 2.5 использует другой runtime, чем ранее проверенный Linux Icecast 2.4.4.
