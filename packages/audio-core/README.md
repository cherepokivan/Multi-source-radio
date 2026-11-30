# `@multi-source-radio/audio-core`

Pure TypeScript fixed-frame PCM mixer. It supports independent source queues, gain/mute, mono/stereo conversion, linear frame resampling, silence on per-source underrun, bounded queues, summing, peak limiting, and basic counters. It has no native package dependency.

The caller is responsible for decoding audio, packetization, jitter/clock scheduling, transport security, and delivery of the mixed output. Linear interpolation is an initial compatibility converter, not a studio-quality sample-rate converter. This module alone is not a WebRTC server and is not evidence of full Termux media-path compatibility.

Run from the repository root with `pnpm --filter @multi-source-radio/audio-core test` and `pnpm --filter @multi-source-radio/audio-core typecheck`.
