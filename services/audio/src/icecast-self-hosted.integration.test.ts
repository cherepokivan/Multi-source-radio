import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from "werift";
import { WebSocket } from "ws";
import { AudioBackendServer } from "./audio-backend-server";
import { AudioChannelRegistry } from "./audio-channel-registry";

const host = process.env.ICECAST_TEST_HOST;
const port = Number(process.env.ICECAST_TEST_PORT ?? 8_000);
const sourcePassword = process.env.ICECAST_TEST_SOURCE_PASSWORD;
const adminUser = process.env.ICECAST_TEST_ADMIN_USER ?? "admin";
const adminPassword = process.env.ICECAST_TEST_ADMIN_PASSWORD;
const mountpoint = process.env.ICECAST_TEST_MOUNTPOINT ?? "/msr-self-hosted-mix.opus";
const enabled = Boolean(host && sourcePassword && adminPassword);
const ADMIN_TOKEN = "self-hosted-live-test-admin-token-0123456789abcdef";

interface SignalMessage {
  type: string;
  [key: string]: unknown;
}

interface ConnectedSource {
  peer: RTCPeerConnection;
  socket: WebSocket;
  track: MediaStreamTrack<"audio">;
  codec: OpusFrameCodec;
  timer: ReturnType<typeof setInterval>;
  stopSender(): void;
}

describe("self-hosted Icecast server end-to-end", () => {
  const testLive = enabled ? it : it.skip;

  testLive("mixes two independent WebRTC sources into the same real Icecast listener stream", async () => {
    const registry = await AudioChannelRegistry.connect({
      channels: [{
        channelId: "main",
        maxSources: 8,
        icecast: {
          host: host!,
          port,
          mountpoint,
          username: "source",
          password: sourcePassword!,
          bitrate: 96_000,
        },
      }],
    });
    const backend = new AudioBackendServer({ registry, adminToken: ADMIN_TOKEN });
    let listenerReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let sourceA: ConnectedSource | undefined;
    let sourceB: ConnectedSource | undefined;
    let listenerParser: OggStreamReader | undefined;
    const decoder = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    try {
      const address = await backend.listen();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const socketUrl = `ws://127.0.0.1:${address.port}/v1/signaling`;
      sourceA = await connectSource(baseUrl, socketUrl, "test-440hz", 440, 4_401);
      sourceB = await connectSource(baseUrl, socketUrl, "test-880hz", 880, 8_802);
      expect(registry.listSources("main").map(({ sourceId }) => sourceId).sort()).toEqual(["test-440hz", "test-880hz"]);

      const listener = await fetch(`http://${host}:${port}${mountpoint}`);
      expect(listener.status).toBe(200);
      expect(listener.headers.get("content-type")).toMatch(/audio\/ogg/i);
      listenerReader = listener.body?.getReader();
      expect(listenerReader).toBeDefined();
      listenerParser = new OggStreamReader(listenerReader!);

      let heardBoth = false;
      for (let attempts = 0; attempts < 120; attempts += 1) {
        const packet = await listenerParser.nextPacket(5_000);
        if (packet.subarray(0, 8).toString("ascii") === "OpusHead" || packet.subarray(0, 8).toString("ascii") === "OpusTags") continue;
        let frame: Float32Array;
        try {
          frame = decoder.decodeFloat(packet);
        } catch {
          continue;
        }
        if (frame.length !== 1_920) continue;
        if (toneAmplitude(frame, 440) > 0.025 && toneAmplitude(frame, 880) > 0.025) {
          heardBoth = true;
          break;
        }
      }
      expect(heardBoth, "one decoded Icecast listener frame must contain both independent source tones").toBe(true);

      sourceA.stopSender();
      sourceA.socket.terminate();
      await closePeer(sourceA.peer);
      await waitUntil(() => registry.listSources("main").length === 1, "one source remains after disconnect");
      let heardRemainingSource = false;
      for (let attempts = 0; attempts < 80; attempts += 1) {
        const packet = await listenerParser.nextPacket(5_000);
        if (packet.subarray(0, 8).toString("ascii") === "OpusHead" || packet.subarray(0, 8).toString("ascii") === "OpusTags") continue;
        try {
          const frame = decoder.decodeFloat(packet);
          if (frame.length === 1_920 && toneAmplitude(frame, 880) > 0.025) {
            heardRemainingSource = true;
            break;
          }
        } catch {
          // Ignore a packet that the streaming decoder cannot use; later packets continue the same Ogg stream.
        }
      }
      expect(heardRemainingSource, "the listener must continue receiving the other source after one disconnects").toBe(true);

      const authorization = Buffer.from(`${adminUser}:${adminPassword!}`).toString("base64");
      const stats = await fetch(`http://${host}:${port}/admin/stats.xml`, {
        headers: { Authorization: `Basic ${authorization}` },
      });
      expect(stats.status).toBe(200);
      expect(await stats.text()).toContain(`<source mount="${mountpoint}">`);
    } finally {
      sourceA?.stopSender();
      sourceB?.stopSender();
      sourceA?.socket.terminate();
      sourceB?.socket.terminate();
      listenerReader?.cancel().catch(() => undefined);
      await closePeer(sourceA?.peer);
      await closePeer(sourceB?.peer);
      decoder.free();
      await backend.close();
      registry.close();
    }
  }, 45_000);
});

async function connectSource(baseUrl: string, socketUrl: string, sourceId: string, frequencyHz: number, ssrc: number): Promise<ConnectedSource> {
  const tokenResponse = await fetch(`${baseUrl}/v1/channels/main/source-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId, name: sourceId, type: "external" }),
  });
  expect(tokenResponse.status).toBe(201);
  const { token } = await tokenResponse.json() as { token: string };
  const peer = new RTCPeerConnection();
  const socket = new WebSocket(socketUrl);
  const track = new MediaStreamTrack({
    kind: "audio",
    codec: new RTCRtpCodecParameters({ mimeType: "audio/OPUS", clockRate: 48_000, channels: 2, payloadType: 111 }),
  });
  const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
  const signal = makeSignalReader(socket);
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    peer.addTrack(track);
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "authenticate", token }));
    expect((await signal("authenticated")).type).toBe("authenticated");
    await peer.setLocalDescription(await peer.createOffer());
    socket.send(JSON.stringify({ type: "offer", sdp: peer.localDescription!.sdp }));
    const answer = await signal("answer");
    expect(answer.descriptionType).toBe("answer");
    await peer.setRemoteDescription({ type: "answer", sdp: String(answer.sdp) });
    await waitUntil(() => peer.connectionState === "connected", `WebRTC connection for ${sourceId}`);

    const pcm = new Float32Array(1_920);
    for (let sample = 0; sample < 960; sample += 1) {
      const value = 0.12 * Math.sin((2 * Math.PI * frequencyHz * sample) / 48_000);
      pcm[sample * 2] = value;
      pcm[sample * 2 + 1] = value;
    }
    const payload = Buffer.from(codec.encodeFloat32(pcm));
    let sequenceNumber = 1;
    let timestamp = 0;
    let senderStopped = false;
    const sendFrame = () => {
      track.writeRtp(new RtpPacket(
        new RtpHeader({ version: 2, marker: false, payloadType: 111, sequenceNumber, timestamp, ssrc }),
        Buffer.from(payload),
      ));
      sequenceNumber = (sequenceNumber + 1) & 0xffff;
      timestamp = (timestamp + 960) >>> 0;
    };
    timer = setInterval(sendFrame, 20);
    await signal("source-connected");
    const source: ConnectedSource = {
      peer,
      socket,
      track,
      codec,
      timer,
      stopSender() {
        clearInterval(source.timer);
        if (!senderStopped) {
          senderStopped = true;
          source.codec.free();
        }
      },
    };
    return source;
  } catch (error) {
    if (timer !== undefined) clearInterval(timer);
    codec.free();
    socket.terminate();
    await closePeer(peer);
    throw error;
  }
}

function makeSignalReader(socket: WebSocket): (type: string) => Promise<SignalMessage> {
  const messages = new Map<string, SignalMessage[]>();
  const waiters = new Map<string, Array<(message: SignalMessage) => void>>();
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as SignalMessage;
    const waiter = waiters.get(message.type)?.shift();
    if (waiter) waiter(message);
    else messages.set(message.type, [...(messages.get(message.type) ?? []), message]);
  });
  socket.on("error", (error) => {
    for (const pending of waiters.values()) {
      for (const resolve of pending) resolve({ type: "error", error: String(error) });
    }
    waiters.clear();
  });
  return (type) => {
    const queue = messages.get(type);
    if (queue?.length) {
      const [message, ...rest] = queue;
      messages.set(type, rest);
      return Promise.resolve(message!);
    }
    return new Promise((resolve) => waiters.set(type, [...(waiters.get(type) ?? []), resolve]));
  };
}

class OggStreamReader {
  private buffer = Buffer.alloc(0);
  private readonly pending = new Array<Buffer>();

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async nextPacket(timeoutMs: number): Promise<Buffer> {
    const bufferedPacket = this.pending.shift();
    if (bufferedPacket) return bufferedPacket;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.parseAvailablePages();
      const packet = this.pending.shift();
      if (packet) return packet;
      const remainingMs = deadline - Date.now();
      const chunk = await readChunkWithTimeout(this.reader, remainingMs);
      this.buffer = Buffer.concat([this.buffer, chunk]);
    }
    throw new Error("Timed out waiting for an Icecast Ogg packet");
  }

  private parseAvailablePages(): void {
    while (true) {
      const capture = this.buffer.indexOf("OggS", 0, "ascii");
      if (capture < 0) {
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.byteLength - 3));
        return;
      }
      if (capture > 0) this.buffer = this.buffer.subarray(capture);
      if (this.buffer.byteLength < 27) return;
      const segmentCount = this.buffer[26]!;
      const lacingEnd = 27 + segmentCount;
      if (this.buffer.byteLength < lacingEnd) return;
      const bodyLength = this.buffer.subarray(27, lacingEnd).reduce((total, segment) => total + segment, 0);
      const pageLength = lacingEnd + bodyLength;
      if (this.buffer.byteLength < pageLength) return;
      const packet = this.buffer.subarray(lacingEnd, pageLength);
      this.pending.push(Buffer.from(packet));
      this.buffer = this.buffer.subarray(pageLength);
    }
  }
}

async function readChunkWithTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read().then((result) => {
        if (result.done) throw new Error("Icecast listener ended before the expected audio packet arrived");
        return Buffer.from(result.value);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for an Icecast Ogg packet")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toneAmplitude(frame: Float32Array, frequencyHz: number): number {
  let real = 0;
  let imaginary = 0;
  const samples = frame.length / 2;
  for (let index = 0; index < samples; index += 1) {
    const mono = (frame[index * 2]! + frame[index * 2 + 1]!) / 2;
    const angle = (2 * Math.PI * frequencyHz * index) / 48_000;
    real += mono * Math.cos(angle);
    imaginary += mono * Math.sin(angle);
  }
  return (2 * Math.hypot(real, imaginary)) / samples;
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function closePeer(peer: RTCPeerConnection | undefined): Promise<void> {
  if (peer && peer.connectionState !== "closed") await peer.close();
}
