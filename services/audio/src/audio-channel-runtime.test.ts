import { createServer, type Server } from "node:net";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { MediaStreamTrack, RTCRtpCodecParameters } from "werift";
import { AudioChannelRuntime } from "./audio-channel-runtime";

describe("AudioChannelRuntime", () => {
  it("keeps one Icecast mix running when an independent source is removed", async () => {
    const mock = await startMockSource();
    const channel = await AudioChannelRuntime.connect({
      channelId: "main",
      icecast: {
        host: "127.0.0.1",
        port: mock.port,
        mountpoint: "/main.opus",
        password: "server-side-only",
      },
      maxSources: 3,
    });

    const first = makeTrack();
    const second = makeTrack();
    await channel.attachSource("android-mic-1", first);
    await channel.attachSource("android-sound-2", second);
    channel.setSourceOptions("android-sound-2", { gain: 0.65 });
    expect(channel.sourceCount).toBe(2);
    expect(channel.stats.inputSources).toBe(2);

    expect(channel.removeSource("android-mic-1")).toBe(true);
    expect(channel.sourceCount).toBe(1);
    expect(channel.stats.inputSources).toBe(1);
    expect(channel.stats.schedulerRunning).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));

    channel.close();
    const body = await mock.body;
    expect(body.subarray(0, 4).toString("ascii")).toBe("OggS");
    expect(body.includes(Buffer.from("OpusHead"))).toBe(true);
    await closeServer(mock.server);
  });

  it("enforces one channel's configured source limit and closes cleanly", async () => {
    const mock = await startMockSource();
    const channel = await AudioChannelRuntime.connect({
      channelId: "limited",
      icecast: { host: "127.0.0.1", port: mock.port, mountpoint: "/limited.opus", password: "server-secret" },
      maxSources: 1,
    });
    await channel.attachSource("source-1", makeTrack());
    await expect(channel.attachSource("source-2", makeTrack())).rejects.toThrow(/source limit/);
    channel.close();
    await mock.body;
    await closeServer(mock.server);
  });
});

function makeTrack(): MediaStreamTrack<"audio"> {
  return new MediaStreamTrack({
    kind: "audio",
    remote: true,
    codec: new RTCRtpCodecParameters({
      mimeType: "audio/opus",
      clockRate: 48_000,
      channels: 1,
      payloadType: 111,
    }),
  });
}

async function startMockSource(): Promise<{ port: number; server: Server; body: Promise<Buffer> }> {
  let resolveBody!: (body: Buffer) => void;
  const body = new Promise<Buffer>((resolve) => { resolveBody = resolve; });
  const server = createServer((socket) => {
    let headers = Buffer.alloc(0);
    let accepted = false;
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (!accepted) {
        headers = Buffer.concat([headers, chunk]);
        const end = headers.indexOf("\r\n\r\n");
        if (end < 0) return;
        accepted = true;
        received = headers.subarray(end + 4);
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
  if (!address || typeof address === "string") throw new Error("Mock source did not bind to a TCP port");
  return { port: address.port, server, body };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}
