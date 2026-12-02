# `@multi-source-radio/audio-core`

Pure TypeScript fixed-frame PCM mixer. It supports independent source queues, gain/mute, mono/stereo conversion, linear frame resampling, silence on per-source underrun, bounded queues, summing, peak limiting, and basic counters. It has no native package dependency.

The caller is responsible for decoding audio, packetization, jitter/clock scheduling, transport security, and delivery of the mixed output. Linear interpolation is an initial compatibility converter, not a studio-quality sample-rate converter. This module alone is not a WebRTC server. Its tests ran as part of the repository-wide candidate check on a physical Android ARM64/Termux device on 2026-12-02, but that does not establish production readiness or client/network interoperability.

Run from the repository root with `pnpm --filter @multi-source-radio/audio-core test` and `pnpm --filter @multi-source-radio/audio-core typecheck`.
