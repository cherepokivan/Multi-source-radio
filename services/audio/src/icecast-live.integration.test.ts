import { describe, expect, it } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import { IcecastOpusOutput } from "./icecast-opus-output";

const host = process.env.ICECAST_TEST_HOST;
const port = Number(process.env.ICECAST_TEST_PORT ?? 8_000);
const sourcePassword = process.env.ICECAST_TEST_SOURCE_PASSWORD;
const adminUser = process.env.ICECAST_TEST_ADMIN_USER ?? "admin";
const adminPassword = process.env.ICECAST_TEST_ADMIN_PASSWORD;
const mountpoint = process.env.ICECAST_TEST_MOUNTPOINT ?? "/msr-integration.opus";
const enabled = Boolean(host && sourcePassword && adminPassword);

describe("Icecast live integration", () => {
  const testLive = enabled ? it : it.skip;

  testLive("Icecast accepts the mixed Ogg Opus source and serves the same mount to a listener", async () => {
    const output = await IcecastOpusOutput.connect({
      host: host!,
      port,
      mountpoint,
      password: sourcePassword!,
      username: "source",
      bitrate: 96_000,
    });
    try {
      const listenerResponse = await fetch(`http://${host}:${port}${mountpoint}`);
      expect(listenerResponse.status).toBe(200);
      const reader = listenerResponse.body?.getReader();
      expect(reader).toBeDefined();

      const silence = new Float32Array(1_920);
      for (let frame = 0; frame < 10; frame += 1) {
        output.pushMixedFrame(silence);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const firstListenerChunk = await Promise.race([
        reader!.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Icecast listener did not receive audio")), 5_000)),
      ]);
      expect(firstListenerChunk.done).toBe(false);
      expect(firstListenerChunk.value?.byteLength).toBeGreaterThan(0);
      const listenerPages = parseOggPages(Buffer.from(firstListenerChunk.value!));
      expect(listenerPages.length).toBeGreaterThanOrEqual(3);
      expect(listenerPages[0]!.packet.subarray(0, 8).toString("ascii")).toBe("OpusHead");
      expect(listenerPages[1]!.packet.subarray(0, 8).toString("ascii")).toBe("OpusTags");
      const decoder = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
      try {
        expect(decoder.decodeFloat(listenerPages[2]!.packet)).toHaveLength(1_920);
      } finally {
        decoder.free();
      }
      await reader!.cancel();

      const authorization = Buffer.from(`${adminUser}:${adminPassword!}`).toString("base64");
      const response = await fetch(`http://${host}:${port}/admin/stats.xml`, {
        headers: { Authorization: `Basic ${authorization}` },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`<source mount="${mountpoint}">`);
    } finally {
      output.close();
    }
  }, 15_000);
});

function parseOggPages(stream: Buffer): Array<{ packet: Buffer }> {
  const pages: Array<{ packet: Buffer }> = [];
  let offset = 0;
  while (offset + 27 <= stream.byteLength && stream.subarray(offset, offset + 4).toString("ascii") === "OggS") {
    const segmentCount = stream[offset + 26]!;
    const lacingStart = offset + 27;
    if (lacingStart + segmentCount > stream.byteLength) break;
    const lacing = stream.subarray(lacingStart, lacingStart + segmentCount);
    const bodyLength = [...lacing].reduce((total, value) => total + value, 0);
    const pageLength = 27 + segmentCount + bodyLength;
    if (offset + pageLength > stream.byteLength) break;
    const packetStart = offset + 27 + segmentCount;
    pages.push({ packet: stream.subarray(packetStart, packetStart + bodyLength) });
    offset += pageLength;
  }
  return pages;
}
