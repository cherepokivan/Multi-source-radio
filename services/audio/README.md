# Audio service RTP/PCM bridge spike

`OpusRtpMixer` joins already-negotiated `werift` audio tracks to the shared PCM mixer:

1. Each input track's raw Opus RTP payload is decoded by its own `OpusFrameCodec` instance.
2. Decoded PCM fragments are buffered into 20 ms frames and submitted to `PcmAudioMixer`.
3. `start()` emits one mixed 20 ms stereo frame on a monotonic cadence, encodes it as Opus, and writes a new RTP packet to every attached local output track. Missed deadlines are skipped; the scheduler does not send catch-up bursts.
4. `stop()` cancels the pending timer. `mixNextRtpPacket()` remains available for tests or manually paced use; do not call it concurrently with `start()`.
5. Each output track uses the payload type negotiated with that listener.

The service does not create `RTCPeerConnection`s, exchange SDP/ICE candidates, or provide TURN configuration. The caller owns signaling and must attach only tracks whose Opus parameters have been negotiated. A scheduled mix/encode failure stops the loop, increments `schedulerErrors`, records `lastSchedulerError`, and invokes the optional `onSchedulerError` callback. Individual output-track write failures are counted separately. This prototype still does not implement jitter/reordering buffers, RTP sequence/timestamp-based input accounting, packet-loss concealment (PLC), reconnects, or channel/authentication logic.

`pnpm --filter @multi-source-radio/audio-service test:e2e` runs a real local loopback through four `werift` peer connections: a source sends repeated RTP frames to a server-side receiver, the bridge continuously mixes them, and another server-side connection sends multiple scheduled output packets to a listener. This passed on Node.js/Linux with local ICE candidates and DTLS/SRTP. It does not prove browser interoperability, reachability over the public internet, TURN behavior, or compatibility with Android/Termux ARM64. Do not treat this package as a production server yet.
