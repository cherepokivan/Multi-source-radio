# Audio service RTP/PCM bridge spike

`OpusRtpMixer` joins already-negotiated `werift` audio tracks to the shared PCM mixer:

1. Each input track's raw Opus RTP payload is decoded by its own `OpusFrameCodec` instance.
2. Decoded PCM fragments are buffered into 20 ms frames and submitted to `PcmAudioMixer`.
3. `mixNextRtpPacket()` consumes one 20 ms stereo mix, encodes it as Opus, and writes a new RTP packet to every attached local output track.
4. Each output track uses the payload type negotiated with that listener.

The service does not create `RTCPeerConnection`s, exchange SDP/ICE candidates, provide TURN configuration, or schedule `mixNextRtpPacket()`. The caller must run that method at 20 ms intervals and attach only tracks whose Opus parameters have been negotiated. The prototype does not implement jitter/reordering buffers, sequence/timestamp-based loss recovery, PLC for missing RTP packets, reconnects, or channel/authentication logic.

`pnpm --filter @multi-source-radio/audio-service test:e2e` runs a real local loopback through four `werift` peer connections: a source sends RTP to a server-side receiver, the bridge mixes it, and another server-side connection sends the output to a listener. This passed on Node.js/Linux with local ICE candidates and DTLS/SRTP. It does not prove browser interoperability, reachability over the public internet, TURN behavior, or compatibility with Android/Termux ARM64. Do not treat this package as a production server yet.
