import { describe, expect, it } from "vitest";
import { OpusFrameCodec } from "./opus-frame-codec.js";

function makeTone(sampleCount: number, sampleRate: number, channels: number): Float32Array {
  const frame = new Float32Array(sampleCount * channels);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * sample) / sampleRate);
    for (let channel = 0; channel < channels; channel += 1) {
      frame[sample * channels + channel] = value;
    }
  }
  return frame;
}

describe("OpusFrameCodec", () => {
  it("encodes and decodes one 48 kHz mono voice frame", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 });
    try {
      const input = makeTone(codec.frameSize, codec.sampleRate, codec.channels);
      const packet = codec.encodeFloat32(input);
      const decoded = codec.decodeFloat(packet);

      expect(packet.byteLength).toBeGreaterThan(0);
      expect(decoded).toHaveLength(codec.frameSize);
      expect([...decoded].every(Number.isFinite)).toBe(true);
      expect(Math.max(...decoded.map(Math.abs))).toBeGreaterThan(0.05);
    } finally {
      codec.free();
    }
  });

  it("supports stereo interleaved frames", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    try {
      const input = makeTone(codec.frameSize, codec.sampleRate, codec.channels);
      const decoded = codec.decodeFloat(codec.encodeFloat32(input));
      expect(decoded).toHaveLength(codec.frameSize * 2);
    } finally {
      codec.free();
    }
  });

  it("encodes and decodes a 10 ms packet with an explicit frame size", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 });
    try {
      const input = makeTone(480, codec.sampleRate, codec.channels);
      const packet = codec.encodeFloat32(input, 480);
      expect(codec.decodeFloat(packet)).toHaveLength(480);
    } finally {
      codec.free();
    }
  });

  it("conceals a missing packet without requiring an empty payload", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 });
    try {
      const input = makeTone(codec.frameSize, codec.sampleRate, codec.channels);
      codec.decodeFloat(codec.encodeFloat32(input));
      expect(codec.concealLostPacket()).toHaveLength(codec.frameSize);
      expect(codec.concealLostPacket(480)).toHaveLength(480);
      expect(codec.concealLostPacket(1_920)).toHaveLength(1_920);
    } finally {
      codec.free();
    }
  });

  it("resets stream history by recreating the decoder handle", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 });
    try {
      const input = makeTone(codec.frameSize, codec.sampleRate, codec.channels);
      const packet = codec.encodeFloat32(input);
      codec.decodeFloat(packet);
      await codec.resetDecoder();
      expect(codec.decodeFloat(packet)).toHaveLength(codec.frameSize);
    } finally {
      codec.free();
    }
  });

  it("exposes encoder lookahead and accepts a configured bitrate", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2, bitrate: 96_000 });
    try {
      expect(codec.getLookaheadSamples()).toBeGreaterThan(0);
      codec.setBitrate(64_000);
      expect(() => codec.setBitrate(5_999)).toThrow(/bitrate/);
    } finally {
      codec.free();
    }
    await expect(OpusFrameCodec.create({ bitrate: 0 })).rejects.toThrow(/bitrate/);
  });

  it("rejects unexpected PCM lengths, empty packets, and use after free", async () => {
    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 });
    expect(() => codec.encodeFloat32(new Float32Array(10))).toThrow(/Expected/);
    expect(() => codec.decodeFloat(new Uint8Array())).toThrow(/must not be empty/);
    codec.free();
    expect(() => codec.concealLostPacket()).toThrow(/freed/);
  });
});
