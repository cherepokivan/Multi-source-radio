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

`pnpm --filter @multi-source-radio/audio-service test:e2e` runs local WebRTC loopbacks over real ICE/DTLS/SRTP. The packet-recovery test uses four `werift` peers; it deterministically holds one received packet until the next packet is queued, then drops another at the bridge's RTP ingress. It asserts one reorder, one loss, and 960 concealed samples. This tests recovery at bridge ingress, not network-level UDP loss or reordering; it passed five consecutive reruns. A second test uses six peers: two independent sources send different tones to separate server-side receivers, the bridge produces one shared output, and the listener decodes a frame containing both tones. This verifies simultaneous summing in the experimental audio bridge and passed five consecutive targeted reruns. Neither test proves browser interoperability, public-internet reachability, TURN behavior, or compatibility with Android/Termux ARM64. The package is not a production server.
