import { createServer, type Server } from "node:net";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import { IcecastOpusOutput } from "./icecast-opus-output";

interface MockIcecast {
  port: number;
  server: Server;
  request: Promise<string>;
  body: Promise<Buffer>;
}

describe("IcecastOpusOutput", () => {
  it("connects with server-only credentials and publishes a decodable mixed Ogg Opus stream", async () => {
    const mock = await startMockIcecast();
    const output = await IcecastOpusOutput.connect({
      host: "127.0.0.1",
      port: mock.port,
      mountpoint: "/main.opus",
      username: "source",
      password: "server-secret",
      bitrate: 96_000,
    });

    const request = await mock.request;
    expect(request).toContain("SOURCE /main.opus HTTP/1.0");
    expect(request).toContain(`Authorization: Basic ${Buffer.from("source:server-secret").toString("base64")}`);
    expect(request).toContain("Content-Type: audio/ogg");
    expect(request).not.toMatch(/Transfer-Encoding|Content-Length/i);

    const frame = new Float32Array(1_920);
    for (let sample = 0; sample < 960; sample += 1) {
      const value = 0.25 * Math.sin((2 * Math.PI * 440 * sample) / 48_000);
      frame[sample * 2] = value;
      frame[sample * 2 + 1] = value;
    }
    output.pushMixedFrame(frame);
    output.close();

    const bytes = await mock.body;
    const pages = parseOggPages(bytes);
    expect(pages).toHaveLength(3);
    expect(pages[0]!.packet.subarray(0, 8).toString("ascii")).toBe("OpusHead");
    expect(pages[1]!.packet.subarray(0, 8).toString("ascii")).toBe("OpusTags");
    expect(pages[2]!.granule).toBe(BigInt(pages[0]!.packet.readUInt16LE(10) + 960));

    const decoder = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    try {
      const decoded = decoder.decodeFloat(pages[2]!.packet);
      expect(decoded).toHaveLength(1_920);
      expect(decoded.some((value) => Math.abs(value) > 0.01)).toBe(true);
    } finally {
      decoder.free();
    }
    await closeServer(mock.server);
  });

  it("reports a precise Icecast rejection without exposing the source password", async () => {
    const mock = await startMockIcecast("HTTP/1.0 401 Authentication Required\r\n\r\n");
    await expect(IcecastOpusOutput.connect({
      host: "127.0.0.1",
      port: mock.port,
      mountpoint: "/bad.opus",
      password: "do-not-leak-this",
    })).rejects.toThrow(/401 Authentication Required/);
    await closeServer(mock.server);
  });
});

async function startMockIcecast(response = "HTTP/1.0 200 OK\r\n\r\n"): Promise<MockIcecast> {
  let resolveRequest!: (request: string) => void;
  let resolveBody!: (body: Buffer) => void;
  const request = new Promise<string>((resolve) => { resolveRequest = resolve; });
  const body = new Promise<Buffer>((resolve) => { resolveBody = resolve; });
  const server = createServer((socket) => {
    let requestBytes = Buffer.alloc(0);
    let requestComplete = false;
    let bodyBytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (!requestComplete) {
        requestBytes = Buffer.concat([requestBytes, chunk]);
        const headerEnd = requestBytes.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        requestComplete = true;
        resolveRequest(requestBytes.subarray(0, headerEnd).toString("latin1"));
        const initialBody = requestBytes.subarray(headerEnd + 4);
        if (initialBody.byteLength > 0) bodyBytes = Buffer.concat([bodyBytes, initialBody]);
        socket.write(response);
      } else {
        bodyBytes = Buffer.concat([bodyBytes, chunk]);
      }
    });
    socket.on("close", () => resolveBody(bodyBytes));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock Icecast did not bind to a TCP port");
  return { server, port: address.port, request, body };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}

function parseOggPages(stream: Buffer): Array<{ granule: bigint; packet: Buffer }> {
  const pages: Array<{ granule: bigint; packet: Buffer }> = [];
  let offset = 0;
  while (offset < stream.byteLength) {
    if (stream.subarray(offset, offset + 4).toString("ascii") !== "OggS") {
      throw new Error(`Invalid Ogg capture pattern at offset ${offset}`);
    }
    const segmentCount = stream[offset + 26]!;
    const lacingStart = offset + 27;
    const lacing = stream.subarray(lacingStart, lacingStart + segmentCount);
    const bodyLength = [...lacing].reduce((total, value) => total + value, 0);
    const bodyStart = lacingStart + segmentCount;
    const pageLength = 27 + segmentCount + bodyLength;
    const packet = stream.subarray(bodyStart, bodyStart + bodyLength);
    if ([...lacing].at(-1) === 255) throw new Error("Unexpected continued packet in one-page-per-packet stream");
    pages.push({ granule: stream.readBigInt64LE(offset + 6), packet });
    offset += pageLength;
  }
  return pages;
}
