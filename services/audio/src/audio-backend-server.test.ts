import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from "werift";
import { WebSocket } from "ws";
import type { AudioChannelRuntimeOptions } from "./audio-channel-runtime";
import { AudioChannelRegistry, type AudioChannelHandle } from "./audio-channel-registry";
import { AudioBackendServer } from "./audio-backend-server";

const ADMIN_TOKEN = "integration-test-admin-token-0123456789abcdef";

class FakeRuntime implements AudioChannelHandle {
  readonly attached = new Set<string>();
  readonly sourceOptions = new Map<string, { gain?: number; muted?: boolean }>();
  closed = false;
  constructor(readonly channelId: string) {}
  get sourceCount(): number { return this.attached.size; }
  async attachSource(sourceId: string): Promise<() => void> {
    if (this.attached.has(sourceId)) throw new Error("duplicate source");
    this.attached.add(sourceId);
    return () => { this.attached.delete(sourceId); };
  }
  setSourceOptions(sourceId: string, options: { gain?: number; muted?: boolean }): void {
    if (!this.attached.has(sourceId)) throw new Error("unknown source");
    this.sourceOptions.set(sourceId, options);
  }
  removeSource(sourceId: string): boolean { return this.attached.delete(sourceId); }
  close(): void { this.closed = true; this.attached.clear(); }
}

class DeferredAttachRuntime extends FakeRuntime {
  private releaseAttach!: () => void;
  private markStarted!: () => void;
  readonly attachStarted = new Promise<void>((resolve) => { this.markStarted = resolve; });
  private readonly attachGate = new Promise<void>((resolve) => { this.releaseAttach = resolve; });

  async attachSource(sourceId: string): Promise<() => void> {
    this.markStarted();
    await this.attachGate;
    return super.attachSource(sourceId);
  }

  resumeAttach(): void { this.releaseAttach(); }
}

async function createHarness(makeRuntime: (channelId: string) => FakeRuntime = (channelId) => new FakeRuntime(channelId)) {
  const runtimes = new Map<string, FakeRuntime>();
  const registry = await AudioChannelRegistry.connect({
    channels: [{ channelId: "main", icecast: { host: "localhost", port: 8000, mountpoint: "/main.opus", password: "only-for-runtime" } }],
    createRuntime: async (options: AudioChannelRuntimeOptions) => {
      const runtime = makeRuntime(options.channelId);
      runtimes.set(options.channelId, runtime);
      return runtime;
    },
  });
  const backend = new AudioBackendServer({ registry, adminToken: ADMIN_TOKEN, allowedOrigins: ["https://radio.example"] });
  const address = await backend.listen();
  return {
    registry,
    backend,
    runtimes,
    baseUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/v1/signaling`,
    async close() { await backend.close(); registry.close(); },
  };
}

async function requestToken(baseUrl: string, sourceId = "phone-mic") {
  const response = await fetch(`${baseUrl}/v1/channels/main/source-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId, name: "Phone microphone", type: "android-microphone" }),
  });
  expect(response.status).toBe(201);
  return await response.json() as { token: string; expiresAt: string };
}

function createSignalReader(socket: WebSocket): (type: string) => Promise<Record<string, unknown>> {
  const buffered = new Map<string, Record<string, unknown>[]>();
  const waiters = new Map<string, Array<(message: Record<string, unknown>) => void>>();
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as Record<string, unknown>;
    const waiter = waiters.get(String(message.type))?.shift();
    if (waiter) waiter(message);
    else buffered.set(String(message.type), [...(buffered.get(String(message.type)) ?? []), message]);
  });
  return (type) => {
    const queued = buffered.get(type);
    if (queued?.length) {
      const [message, ...remaining] = queued;
      buffered.set(type, remaining);
      return Promise.resolve(message!);
    }
    return new Promise((resolve) => {
      waiters.set(type, [...(waiters.get(type) ?? []), resolve]);
    });
  };
}

function makeSourceTrack(): MediaStreamTrack<"audio"> {
  return new MediaStreamTrack({
    kind: "audio",
    codec: new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48_000, channels: 2, payloadType: 111 }),
  });
}

async function closePeer(peer: RTCPeerConnection): Promise<void> {
  if (peer.connectionState !== "closed") await peer.close();
}

describe("AudioBackendServer", () => {
  it("requires admin bearer authorization and applies Origin allowlist", async () => {
    const h = await createHarness();
    try {
      const unauthorized = await fetch(`${h.baseUrl}/v1/channels`);
      expect(unauthorized.status).toBe(401);
      const authorized = await fetch(`${h.baseUrl}/v1/channels`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, Origin: "https://radio.example" },
      });
      expect(authorized.status).toBe(200);
      expect(authorized.headers.get("access-control-allow-origin")).toBe("https://radio.example");
      const deniedOrigin = await fetch(`${h.baseUrl}/v1/channels`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, Origin: "https://attacker.example" },
      });
      expect(deniedOrigin.status).toBe(403);

      const deniedWebSocket = new WebSocket(h.wsUrl, { origin: "https://attacker.example" });
      const [error] = await once(deniedWebSocket, "error");
      expect(error).toBeDefined();

      const invalidTokenSocket = new WebSocket(h.wsUrl);
      await once(invalidTokenSocket, "open");
      invalidTokenSocket.send(JSON.stringify({ type: "authenticate", token: "not-a-valid-token" }));
      const [closeCode] = await once(invalidTokenSocket, "close");
      expect(closeCode).toBe(4401);
    } finally {
      await h.close();
    }
  });

  it("negotiates a real WebRTC audio source using a one-use token and cleans it up on disconnect", async () => {
    const h = await createHarness();
    const clientPeer = new RTCPeerConnection();
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    let sourceTrack: MediaStreamTrack<"audio"> | undefined;
    let sourceTimer: ReturnType<typeof setInterval> | undefined;
    let socket: WebSocket | undefined;
    try {
      const token = await requestToken(h.baseUrl);
      socket = new WebSocket(h.wsUrl, { origin: "https://radio.example" });
      await once(socket, "open");
      const readSignal = createSignalReader(socket);
      socket.send(JSON.stringify({ type: "authenticate", token: token.token }));
      const authenticated = await readSignal("authenticated");
      expect(authenticated).toMatchObject({ type: "authenticated", apiVersion: 1, channelId: "main", sourceId: "phone-mic" });

      sourceTrack = makeSourceTrack();
      clientPeer.addTrack(sourceTrack);
      await clientPeer.setLocalDescription(await clientPeer.createOffer());
      socket.send(JSON.stringify({ type: "offer", sdp: clientPeer.localDescription!.sdp }));
      const answer = await readSignal("answer");
      expect(answer.type).toBe("answer");
      expect(answer.descriptionType).toBe("answer");
      expect(typeof answer.sdp).toBe("string");
      await clientPeer.setRemoteDescription({ type: "answer", sdp: answer.sdp as string });
      await waitUntil(() => clientPeer.connectionState === "connected", "WebRTC source connection");

      let sequenceNumber = 1;
      let timestamp = 0;
      const payload = Buffer.from(codec.encodeFloat32(new Float32Array(1_920)));
      sourceTimer = setInterval(() => {
        sourceTrack!.writeRtp(new RtpPacket(
          new RtpHeader({ version: 2, marker: false, payloadType: 111, sequenceNumber, timestamp, ssrc: 1_234 }),
          Buffer.from(payload),
        ));
        sequenceNumber = (sequenceNumber + 1) & 0xffff;
        timestamp = (timestamp + 960) >>> 0;
      }, 20);

      const connected = await readSignal("source-connected");
      expect(connected).toMatchObject({
        type: "source-connected",
        source: { channelId: "main", sourceId: "phone-mic", name: "Phone microphone", status: "connected" },
      });
      expect(h.runtimes.get("main")!.attached.has("phone-mic")).toBe(true);
      expect(h.registry.listSources("main")).toHaveLength(1);

      socket.close();
      await once(socket, "close");
      await waitUntil(() => h.registry.listSources("main").length === 0, "source cleanup after signaling disconnect");
      expect(h.runtimes.get("main")!.attached.size).toBe(0);
    } finally {
      if (sourceTimer !== undefined) clearInterval(sourceTimer);
      socket?.terminate();
      await closePeer(clientPeer);
      codec.free();
      await h.close();
    }
  }, 20_000);

  it("detaches a source when the signaling socket closes while async track attachment is pending", async () => {
    const delayedRuntime = new DeferredAttachRuntime("main");
    const h = await createHarness(() => delayedRuntime);
    const clientPeer = new RTCPeerConnection();
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    const sourceTrack = makeSourceTrack();
    let sourceTimer: ReturnType<typeof setInterval> | undefined;
    let socket: WebSocket | undefined;
    try {
      const token = await requestToken(h.baseUrl, "pending-attach");
      socket = new WebSocket(h.wsUrl);
      await once(socket, "open");
      const readSignal = createSignalReader(socket);
      socket.send(JSON.stringify({ type: "authenticate", token: token.token }));
      await readSignal("authenticated");
      clientPeer.addTrack(sourceTrack);
      await clientPeer.setLocalDescription(await clientPeer.createOffer());
      socket.send(JSON.stringify({ type: "offer", sdp: clientPeer.localDescription!.sdp }));
      const answer = await readSignal("answer");
      await clientPeer.setRemoteDescription({ type: "answer", sdp: answer.sdp as string });
      await waitUntil(() => clientPeer.connectionState === "connected", "WebRTC peer before pending attach");

      const payload = Buffer.from(codec.encodeFloat32(new Float32Array(1_920)));
      let sequenceNumber = 1;
      let timestamp = 0;
      sourceTimer = setInterval(() => {
        sourceTrack.writeRtp(new RtpPacket(
          new RtpHeader({ version: 2, marker: false, payloadType: 111, sequenceNumber, timestamp, ssrc: 9_876 }),
          Buffer.from(payload),
        ));
        sequenceNumber = (sequenceNumber + 1) & 0xffff;
        timestamp = (timestamp + 960) >>> 0;
      }, 20);
      await delayedRuntime.attachStarted;

      const socketClosed = once(socket, "close");
      socket.terminate();
      await socketClosed;
      delayedRuntime.resumeAttach();
      await waitUntil(() => delayedRuntime.attached.size === 0, "deferred track detached after session close");
      expect(h.registry.listSources("main")).toHaveLength(0);
    } finally {
      if (sourceTimer !== undefined) clearInterval(sourceTimer);
      socket?.terminate();
      delayedRuntime.resumeAttach();
      await closePeer(clientPeer);
      codec.free();
      await h.close();
    }
  }, 20_000);

  it("carries an authorized WebRTC source through the real channel mixer into its Icecast mount", async () => {
    const icecast = await startMockIcecast();
    const registry = await AudioChannelRegistry.connect({
      channels: [{
        channelId: "main",
        icecast: { host: "127.0.0.1", port: icecast.port, mountpoint: "/integrated.opus", password: "test-runtime-secret" },
      }],
    });
    const backend = new AudioBackendServer({ registry, adminToken: ADMIN_TOKEN });
    const backendAddress = await backend.listen();
    const baseUrl = `http://127.0.0.1:${backendAddress.port}`;
    const socketUrl = `ws://127.0.0.1:${backendAddress.port}/v1/signaling`;
    const clientPeer = new RTCPeerConnection();
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    let sourceTrack: MediaStreamTrack<"audio"> | undefined;
    let sourceTimer: ReturnType<typeof setInterval> | undefined;
    let socket: WebSocket | undefined;
    try {
      const token = await requestToken(baseUrl, "integration-source");
      socket = new WebSocket(socketUrl);
      await once(socket, "open");
      const readSignal = createSignalReader(socket);
      socket.send(JSON.stringify({ type: "authenticate", token: token.token }));
      await readSignal("authenticated");
      sourceTrack = makeSourceTrack();
      clientPeer.addTrack(sourceTrack);
      await clientPeer.setLocalDescription(await clientPeer.createOffer());
      socket.send(JSON.stringify({ type: "offer", sdp: clientPeer.localDescription!.sdp }));
      const answer = await readSignal("answer");
      await clientPeer.setRemoteDescription({ type: "answer", sdp: answer.sdp as string });
      await waitUntil(() => clientPeer.connectionState === "connected", "integrated WebRTC source");

      const pcm = new Float32Array(1_920);
      for (let sample = 0; sample < 960; sample += 1) {
        const value = 0.2 * Math.sin((2 * Math.PI * 440 * sample) / 48_000);
        pcm[sample * 2] = value;
        pcm[sample * 2 + 1] = value;
      }
      const payload = Buffer.from(codec.encodeFloat32(pcm));
      let sequenceNumber = 1;
      let timestamp = 0;
      sourceTimer = setInterval(() => {
        sourceTrack!.writeRtp(new RtpPacket(
          new RtpHeader({ version: 2, marker: false, payloadType: 111, sequenceNumber, timestamp, ssrc: 7_654 }),
          Buffer.from(payload),
        ));
        sequenceNumber = (sequenceNumber + 1) & 0xffff;
        timestamp = (timestamp + 960) >>> 0;
      }, 20);
      await readSignal("source-connected");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(registry.listSources("main").map(({ sourceId }) => sourceId)).toEqual(["integration-source"]);
    } finally {
      if (sourceTimer !== undefined) clearInterval(sourceTimer);
      socket?.terminate();
      await closePeer(clientPeer);
      await backend.close();
      registry.close();
      codec.free();
    }
    const published = await icecast.body;
    expect(published.length).toBeGreaterThan(100);
    expect(published.subarray(0, 4).toString("ascii")).toBe("OggS");
    expect(published.includes(Buffer.from("OpusHead"))).toBe(true);
    expect(published.includes(Buffer.from("OpusTags"))).toBe(true);
    await closeNetServer(icecast.server);
  }, 20_000);

  it("issues, revokes, inspects source status and applies server-side gain control", async () => {
    const h = await createHarness();
    try {
      const token = await requestToken(h.baseUrl, "to-control");
      const invalid = await fetch(`${h.baseUrl}/v1/channels/main/sources/to-control`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gain: 0.75, muted: true }),
      });
      expect(invalid.status).toBe(404);
      await h.registry.attachSource(token.token, makeSourceTrack());
      const applied = await fetch(`${h.baseUrl}/v1/channels/main/sources/to-control`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gain: 0.75, muted: true }),
      });
      expect(applied.status).toBe(200);
      expect(h.runtimes.get("main")!.sourceOptions.get("to-control")).toEqual({ gain: 0.75, muted: true });
      const deleted = await fetch(`${h.baseUrl}/v1/channels/main/sources/to-control`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(deleted.status).toBe(200);
      expect(h.registry.listSources("main")).toHaveLength(0);

      const revocable = await requestToken(h.baseUrl, "revocable");
      const revoke = await fetch(`${h.baseUrl}/v1/source-tokens/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: revocable.token }),
      });
      expect(revoke.status).toBe(200);
      expect(await revoke.json()).toEqual({ revoked: true });
      expect(h.registry.inspectSourceToken(revocable.token)).toBeUndefined();
    } finally {
      await h.close();
    }
  });
});

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startMockIcecast(): Promise<{ port: number; server: Server; body: Promise<Buffer> }> {
  let resolveBody!: (body: Buffer) => void;
  const body = new Promise<Buffer>((resolve) => { resolveBody = resolve; });
  const server = createServer((socket) => {
    let received = Buffer.alloc(0);
    let requestComplete = false;
    socket.on("data", (chunk) => {
      if (!requestComplete) {
        received = Buffer.concat([received, chunk]);
        const headerEnd = received.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const header = received.subarray(0, headerEnd).toString("ascii");
        if (!header.startsWith("SOURCE /integrated.opus HTTP/1.")) {
          socket.destroy(new Error("Unexpected Icecast request"));
          return;
        }
        received = received.subarray(headerEnd + 4);
        requestComplete = true;
        socket.write("HTTP/1.0 200 OK\r\n\r\n");
      } else {
        received = Buffer.concat([received, chunk]);
      }
    });
    socket.on("close", () => resolveBody(received));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock Icecast did not bind to TCP");
  return { port: address.port, server, body };
}

async function closeNetServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}
