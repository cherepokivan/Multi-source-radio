# Audio service RTP/PCM bridge spike

`OpusRtpMixer` joins already-negotiated `werift` audio tracks to the shared PCM mixer:

1. Each input track gets an independent, bounded RTP jitter buffer. It primes on two packets or after a 40 ms startup delay, handles 16-bit sequence wrap, and suppresses duplicate and already-late packets.
2. The buffer releases packets in sequence order. A missing sequence waits up to 40 ms by default; a gap larger than four packets is declared immediately. The queue is capped at 128 packets per source. These defaults can be changed through `OpusRtpMixer.create({ jitterBuffer: ... })`.
3. Ordered Opus payloads are decoded by the source's stateful `OpusFrameCodec`. RTP timestamps are tracked at the 48 kHz Opus clock, so timestamp gaps—including gaps without a missing sequence number—can be concealed at their inferred sample duration. PLC uses the decoder's history, supports variable Opus packet lengths, and is capped at 500 ms per gap to bound work after a long outage.
4. Decoded and concealed PCM is assembled into 20 ms frames and submitted to `PcmAudioMixer`.
5. `start()` emits one mixed 20 ms stereo frame on a monotonic cadence. Missed deadlines are skipped; the scheduler does not send catch-up bursts. `stop()` cancels the pending timer. `mixNextRtpPacket()` remains available for tests or manually paced use; do not call it concurrently with `start()`.
6. Each output track uses the payload type negotiated with that listener.

`getStats()` exposes aggregate queue, reorder, duplicate, late, loss, overflow, concealment, and timestamp-discontinuity counters for currently registered sources. A scheduled mix/encode failure stops the loop, increments `schedulerErrors`, records `lastSchedulerError`, and invokes the optional `onSchedulerError` callback. Individual output-track write failures are counted separately.

The service does not create `RTCPeerConnection`s, exchange SDP/ICE candidates, or provide TURN configuration. Opus in-band FEC is not yet used; loss recovery currently relies on PLC. Reorder delay is fixed rather than estimated adaptively, and RTCP jitter/congestion feedback is not implemented. The prototype does not implement reconnects or channel/authentication logic.

`pnpm --filter @multi-source-radio/audio-service test:e2e` runs a real local loopback through four `werift` peer connections: a source sends repeated RTP frames to a server-side receiver, the bridge continuously mixes them, and another server-side connection sends multiple scheduled output packets to a listener. This passed on Node.js/Linux with local ICE candidates and DTLS/SRTP. It does not prove browser interoperability, reachability over the public internet, TURN behavior, or compatibility with Android/Termux ARM64. Do not treat this package as a production server yet.
