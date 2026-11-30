# `@multi-source-radio/audio-codec`

A small wrapper around `libopus-wasm` for one raw Opus frame at a time. Its documented design uses a single-file WebAssembly module in Node and browsers without a native build step. Each independent input stream must own its own codec instance because Opus decoder state is stream-specific.

This package is an early compatibility spike, not a completed WebRTC media server. Browser/desktop runtime tests do not prove execution in Termux; Android ARM64, WebRTC packet integration, mixer scheduling, latency, CPU limits, and a real device run remain open in `TODO.md`.
