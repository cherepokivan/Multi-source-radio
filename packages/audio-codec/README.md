# `@multi-source-radio/audio-codec`

A small wrapper around `libopus-wasm` for one raw Opus frame at a time. Its documented design uses a single-file WebAssembly module in Node and browsers without a native build step. Each independent input stream must own its own codec instance because Opus decoder state is stream-specific.

This package is an early compatibility spike, not a completed WebRTC media server. Its isolated browser/desktop tests alone did not prove Termux execution. On 2026-12-02, the repository-wide `deploy/termux/check-candidate.sh` passed on a physical Android ARM64/Termux device (Android SDK 37, Node.js 26.4.0 arm64, pnpm 12.26.0), including the codec tests. This confirms that the current candidate source tree and tests run in that environment; it does not establish production readiness. Browser/device interoperability, deployed-backend signaling, external networking, latency, and CPU limits remain unverified.
