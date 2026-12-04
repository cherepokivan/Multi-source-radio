# Audio backend API v1 (experimental)

This contract is implemented by `AudioBackendServer` in `services/audio`. It is an initial server-to-server/admin and audio-source contract, not a user-account or channel-permissions system. The API does not expose Icecast source credentials.

## Security and transport

`AudioBackendServer` binds to `127.0.0.1` by default. For remote use, put it behind a TLS reverse proxy and bind it to a private interface. Never expose the plain HTTP listener to an untrusted network. Configure a randomly generated `adminToken` with at least 32 characters in the trusted server process; send it only from a trusted control backend in the `Authorization: Bearer …` header. Do not embed it in Android, browser JavaScript, or a public Vercel deployment.

Browser origins must be explicitly listed in `allowedOrigins`. Native clients without an `Origin` header are accepted and still need a source token for signaling. A source token is scoped to one channel, one source ID, source display name and source type. Tokens are high-entropy, one-use, short-lived (60 seconds by default, at most 10 minutes), held as SHA-256 hashes on the server, and must be revoked if they are no longer needed. The token grants permission only to negotiate one audio source. An application user identity, private-channel ACL, persistent token store, and durable revocation list are not implemented yet.

## HTTP endpoints

All endpoints below use `/v1`. Except for `GET /health`, they require the trusted admin bearer token. JSON responses include `apiVersion: 1` where applicable. Successful admin mutations are not intended to be called directly by an untrusted browser; a separately authenticated control backend should proxy the allowed operations.

- `GET /health` returns `{ status: "ok", apiVersion: 1, channels }`.
- `GET /channels` returns configured channel IDs and currently connected source counts.
- `POST /channels/{channelId}/source-tokens` accepts `{ sourceId, name, type, ttlMs? }`. Supported `type` values are `android-microphone`, `android-soundboard`, `browser-microphone`, `browser-soundboard`, `obs`, and `external`. It returns `{ apiVersion: 1, token, expiresAt }` with HTTP 201.
- `POST /source-tokens/revoke` accepts `{ token }` and returns `{ revoked: boolean }`.
- `GET /channels/{channelId}/sources` returns active source metadata and status.
- `PATCH /channels/{channelId}/sources/{sourceId}` accepts one or both of `{ gain, muted }`. Gain is a linear factor from 0 to 2; the final PCM mixer still applies its limiter.
- `DELETE /channels/{channelId}/sources/{sourceId}` disconnects that input source without stopping other inputs or the channel output.

Errors use a JSON body with an `error` code and a safe message. Invalid requests produce 400, missing resources 404, and duplicate IDs or source-capacity exhaustion 409. API responses are marked `Cache-Control: no-store`.

## WebSocket signaling and media

Connect to `wss://<audio-host>/v1/signaling` (or `ws://127.0.0.1` for local development). Do not put the source token in the URL. Immediately after opening the socket, send the text JSON message:

```json
{"type":"authenticate","token":"<short-lived-source-token>"}
```

The server validates the token and replies:

```json
{"type":"authenticated","apiVersion":1,"channelId":"main","sourceId":"phone-mic"}
```

Create a WebRTC peer connection with exactly one audio sender using Opus at a 48 kHz RTP clock; do not add video, application/data, or a second media section. The client must complete local ICE gathering before sending its SDP offer (v1 uses non-trickle SDP; trickle ICE messages are not implemented). Send exactly one text message:

```json
{"type":"offer","sdp":"<complete SDP offer>"}
```

The server creates one receiver peer for that source, attaches its negotiated audio track to the named channel mixer, and replies with the complete answer:

```json
{"type":"answer","descriptionType":"answer","sdp":"<complete SDP answer>"}
```

After the answer, the server emits:

```json
{"type":"source-connected","source":{"channelId":"main","sourceId":"phone-mic","name":"Phone microphone","type":"android-microphone","status":"connected","connectedAt":"<ISO-8601>"}}
```

A signaling session carries one source and one audio track. Authentication must arrive within 5 seconds; after that, the SDP offer and first source track each have a 10-second deadline. Closing the WebSocket disconnects the source. Server-side cleanup also runs on WebRTC failure or track end, including if a socket closes while the asynchronous source attach is still pending. The server closes malformed signaling with an application WebSocket close code and does not accept binary signaling messages, data channels, a second offer, or non-audio tracks. WebSocket and SDP message sizes are bounded.

The client is responsible for configuring compatible STUN/TURN servers on its WebRTC peer. The server can be configured with its own werift `rtcConfiguration`; v1 has no ICE configuration endpoint and does not expose ICE/TURN credentials over HTTP. Consequently, this implementation is verified only with loopback host candidates; external NAT/CGNAT, TURN, browser and native Android interoperability remain unverified.

## Client behavior and non-goals

A PTT client must capture audio only during the user's hold gesture and ensure that release, app focus loss, signaling loss, or explicit stop disables/stops microphone capture. Each simultaneous Soundboard sound must use its own source ID and WebRTC source token; do not combine microphone and sounds in a client mixer. Gain controls applied through the admin API are server-side source controls, not client-side mix controls.

## Self-hosted Icecast runtime

The repository includes a runnable backend entrypoint and Linux systemd example for a separately installed Icecast 2 daemon; the backend publishes each channel's completed server-side mix to a local Icecast mount. The deployment guide is [`deploy/icecast/README.md`](../deploy/icecast/README.md). `deploy/icecast/test-local-icecast.sh` has passed against Ubuntu Icecast 2.4.4 with two WebRTC sources and a real listener. This is a local Linux loopback result, not evidence of browser/Android interoperability, public TLS/firewall/NAT/TURN, production load, or Termux Icecast support.

V1 does not implement user registration, user sessions, public/private channel policy, per-user management roles, channel CRUD, persistence, automatic source reconnection, per-source heartbeat/activity metering, TURN credential issuance, trickle ICE, listener control, or OBS ingest. It is not yet a production Internet-facing backend. The existing output path is experimental Ogg Opus over Icecast `SOURCE`; transport TLS and Icecast-version compatibility must be configured/tested independently.
