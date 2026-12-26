# Multi-Source Radio — сервер

Этот репозиторий содержит серверную часть Multi-Source Radio. Android-клиент и Vercel-сайт находятся в отдельных репозиториях и будут использовать общий версионируемый API/media contract.

## Текущий статус

Реализованы PCM mixer core, raw Opus WASM кодек и `services/audio` backend v1: он принимает независимые WebRTC источники, сводит их на сервере и публикует общий Ogg Opus поток на собственный Icecast mount. Linux live-тест подтверждён на Icecast 2.4.4. Добавлен Termux installer, который устанавливает Termux Icecast, запускает существующие тесты и проверяет реальную публикацию/listener перед стартом. Текущий код installer ещё не запускался на физическом Android; наличие пакета Icecast 2.5.0-1 в официальном индексе Termux не является подтверждением совместимости. Не проверены браузер/Android-клиент end-to-end, внешний интернет/NAT/TURN, длительная нагрузка, FEC/адаптивный jitter и автоматическое восстановление.

Предыдущий физический Termux прогон подтвердил только Node/media-path тесты и не покрывал новый self-hosted production entrypoint с Icecast. Для установки и пробного запуска используйте [инструкцию Termux](deploy/termux/README.md); до успешного прохождения её live-проверки на телефоне не считайте Icecast/Termux совместимость подтверждённой. См. [план реализации](plan.md) и [критерии готовности](TODO.md).

## Цель

- Несколько независимых источников могут звучать одновременно.
- Сервер смешивает аудио и раздаёт общий выходной поток.
- Vercel используется для сайта и лёгких API, но не для постоянно работающей обработки аудио.
- Один код Backend и общие протоколы используются на Termux и Linux/VPS.

## Границы репозиториев

- `Multi-source-radio` — сервер и его протоколы: `services/audio`, будущие API/signalling компоненты, переносимые audio packages и deployment-инструкции. Vercel не обслуживает постоянный аудиопоток.
- `Multi-source-radio-app` — Android-приложение на Kotlin/Jetpack Compose; оно использует серверный API и медиа-протокол.
- `Multi-source-radio-site` — сайт на Vercel, включая `/listen` и `/control`; он использует тот же серверный контракт и не заменяет аудиосервер.

## Структура серверного репозитория

В репозитории находятся `services/audio`, `packages/audio-core`, `packages/audio-codec`, Linux/Icecast deployment и candidate Termux installer с командами установки и управления. Termux scripts сохраняют backend API на loopback, а listener port привязывают к loopback и текущему LAN IPv4; успешный запуск на физическом Android всё ещё требует проверки. Клиентские приложения не входят в workspace этого репозитория.
