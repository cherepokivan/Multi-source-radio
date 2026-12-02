# Multi-Source Radio — сервер

Этот репозиторий содержит серверную часть Multi-Source Radio. Android-клиент и Vercel-сайт находятся в отдельных репозиториях и будут использовать общий версионируемый API/media contract.

## Текущий статус

Реализованы PCM mixer core, raw Opus WASM кодек и экспериментальный `services/audio` bridge. Он декодирует входящий Opus RTP, упорядочивает пакеты в ограниченном per-source jitter buffer, восстанавливает пропущенное аудио через Opus PLC по RTP timestamp, собирает 20-мс PCM-кадры и отправляет общий Opus RTP слушателям; `start()`/`stop()` управляют планировщиком без catch-up bursts. Реальные ICE/DTLS/SRTP loopback-тесты проверяют reorder/loss recovery на входе bridge и сведение двух независимых источников в один listener-кадр. 2 декабря 2026 года полный candidate check впервые прошёл на физическом Android ARM64/Termux: Android SDK 37, Node.js 26.4.0 arm64, pnpm 12.26.0, установка frozen dependencies, 33 теста и TypeScript typecheck. Это подтверждает запуск экспериментального media path и тестового toolchain на устройстве, но не готовность production server. Инъекция потерь не эмулирует сетевую потерю. Не проверены браузер, внешний интернет/NAT/TURN, длительная нагрузка, FEC/адаптивный jitter, reconnects, полный signaling/backend и реальный Android-клиент.

Termux-проверка на физическом Android ARM64 прошла для текущего экспериментального media path, но здесь ещё нет полноценного backend/audio server. Поэтому это не подтверждение готовности системы для эксплуатации и не основание запускать bridge как самостоятельный сервер. См. [план реализации](plan.md), [критерии готовности](TODO.md) и [границы Termux-проверки](deploy/termux/README.md).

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

Сейчас здесь находятся `services/audio`, `packages/audio-core` и `packages/audio-codec`; в `deploy/termux` добавлен только скрипт проверки кандидата, а не рабочая установка сервера. По мере реализации появятся серверные API/signalling, общие версионируемые протоколы, полноценные deployment-инструкции для Termux и Linux/VPS и эксплуатационная документация. Клиентские приложения не входят в workspace этого репозитория.
