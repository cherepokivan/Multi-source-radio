import { describe, expect, it } from "vitest";
import { OggOpusMuxer } from "./ogg-opus-muxer";

describe("OggOpusMuxer", () => {
  it("emits OpusHead and OpusTags before audio and advances granule positions", () => {
    const muxer = new OggOpusMuxer({ channels: 2, preSkipSamples: 312, serialNumber: 1234 });
    const [headPage, tagsPage] = muxer.initialPages();
    if (!headPage || !tagsPage) throw new Error("Ogg Opus headers were not generated");
    const audioPage = muxer.audioPage(Buffer.from([0xf8, 0xff, 0xfe]), 960);

    const head = parsePage(headPage);
    const tags = parsePage(tagsPage);
    const audio = parsePage(audioPage);

    expect(head.headerType).toBe(0x02);
    expect(head.sequence).toBe(0);
    expect(head.granule).toBe(0n);
    expect(head.packet.subarray(0, 8).toString("ascii")).toBe("OpusHead");
    expect(head.packet[9]).toBe(2);
    expect(head.packet.readUInt16LE(10)).toBe(312);
    expect(head.packet.readUInt32LE(12)).toBe(48_000);

    expect(tags.packet.subarray(0, 8).toString("ascii")).toBe("OpusTags");
    expect(tags.sequence).toBe(1);
    expect(tags.granule).toBe(0n);

    expect(audio.sequence).toBe(2);
    expect(audio.granule).toBe(1_272n);
    for (const page of [headPage, tagsPage, audioPage]) {
      expect(readOggCrc(page)).toBe(computeOggCrc(page));
    }
  });

  it("handles a packet whose size is an exact multiple of 255 bytes", () => {
    const muxer = new OggOpusMuxer({ channels: 1, preSkipSamples: 0, serialNumber: 1 });
    muxer.initialPages();
    const page = muxer.audioPage(Buffer.alloc(255), 960);
    expect(page[26]).toBe(2);
    expect(page[27]).toBe(255);
    expect(page[28]).toBe(0);
    expect(parsePage(page).packet).toHaveLength(255);
  });

  it("rejects invalid setup, oversized packets, and out-of-order use", () => {
    expect(() => new OggOpusMuxer({ channels: 2, preSkipSamples: 65_536 })).toThrow(/preSkipSamples/);
    const muxer = new OggOpusMuxer({ channels: 2, preSkipSamples: 0 });
    expect(() => muxer.audioPage(Buffer.from([1]), 960)).toThrow(/headers/);
    muxer.initialPages();
    expect(() => muxer.audioPage(Buffer.alloc(65_025), 960)).toThrow(/too large/);
  });
});

function parsePage(page: Buffer): {
  headerType: number;
  sequence: number;
  granule: bigint;
  packet: Buffer;
} {
  expect(page.subarray(0, 4).toString("ascii")).toBe("OggS");
  const segmentCount = page[26]!;
  const lacing = page.subarray(27, 27 + segmentCount);
  const body = page.subarray(27 + segmentCount);
  expect([...lacing].at(-1)).not.toBe(255);
  return {
    headerType: page[5]!,
    sequence: page.readUInt32LE(18),
    granule: page.readBigInt64LE(6),
    packet: body,
  };
}

function readOggCrc(page: Buffer): number {
  return page.readUInt32LE(22);
}

function computeOggCrc(page: Buffer): number {
  const crc = Buffer.from(page);
  crc.writeUInt32LE(0, 22);
  let value = 0;
  for (const byte of crc) {
    value = ((value << 8) ^ CRC_TABLE[((value >>> 24) ^ byte) & 0xff]!) >>> 0;
  }
  return value;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = ((value << 1) ^ ((value & 0x8000_0000) === 0 ? 0 : 0x04c11db7)) >>> 0;
    }
    table[index] = value;
  }
  return table;
})();
