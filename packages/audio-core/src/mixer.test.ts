import { describe, expect, it } from "vitest";
import { PcmAudioMixer } from "./mixer.js";

function constantFrame(value: number, length = 20): Float32Array {
  return new Float32Array(length).fill(value);
}

function createMixer(maxQueuedFrames = 3): PcmAudioMixer {
  return new PcmAudioMixer({
    sampleRate: 1_000,
    channels: 1,
    frameDurationMs: 20,
    maxQueuedFrames,
  });
}

describe("PcmAudioMixer", () => {
  it("sums independently registered sources in the same output frame", () => {
    const mixer = createMixer();
    mixer.registerSource("mic");
    mixer.registerSource("sound-1");
    mixer.submitFrame("mic", constantFrame(0.2));
    mixer.submitFrame("sound-1", constantFrame(0.3));

    const output = mixer.mixNextFrame();
    expect(output).toHaveLength(20);
    expect(output[0]).toBeCloseTo(0.5);
    expect(output[19]).toBeCloseTo(0.5);
  });

  it("applies source gain and mute independently", () => {
    const mixer = createMixer();
    mixer.registerSource("mic", { gain: 0.5 });
    mixer.registerSource("sound", { muted: true });
    mixer.submitFrame("mic", constantFrame(0.8));
    mixer.submitFrame("sound", constantFrame(0.7));

    const output = mixer.mixNextFrame();
    expect(output[0]).toBeCloseTo(0.4);
    expect(output[19]).toBeCloseTo(0.4);
  });

  it("limits peaks and reports clipping", () => {
    const mixer = createMixer();
    mixer.registerSource("a");
    mixer.registerSource("b");
    mixer.submitFrame("a", constantFrame(0.8));
    mixer.submitFrame("b", constantFrame(0.7));

    const output = mixer.mixNextFrame();
    expect(output[0]).toBeCloseTo(0.98);
    expect(mixer.getStats().clippedSamples).toBe(20);
    expect(mixer.getStats().peakBeforeLimiter).toBeCloseTo(1.5);
  });

  it("meters the final mix after opposite-phase sources cancel", () => {
    const mixer = createMixer();
    mixer.registerSource("positive");
    mixer.registerSource("negative");
    mixer.submitFrame("positive", constantFrame(0.8));
    mixer.submitFrame("negative", constantFrame(-0.8));

    expect(mixer.mixNextFrame()[0]).toBeCloseTo(0);
    expect(mixer.getStats().peakBeforeLimiter).toBeCloseTo(0);
  });

  it("converts 16 kHz mono frames to the configured 48 kHz stereo format", () => {
    const mixer = new PcmAudioMixer({ sampleRate: 48_000, channels: 2, frameDurationMs: 20 });
    mixer.registerSource("low-rate");
    mixer.submitFrame("low-rate", new Float32Array(320).fill(0.25), 16_000, 1);

    const output = mixer.mixNextFrame();
    expect(output).toHaveLength(1_920);
    expect(output[0]).toBeCloseTo(0.25);
    expect(output[1]).toBeCloseTo(0.25);
    expect(output[output.length - 2]).toBeCloseTo(0.25);
    expect(output[output.length - 1]).toBeCloseTo(0.25);
  });

  it("uses silence for an underrun without blocking other sources", () => {
    const mixer = createMixer();
    mixer.registerSource("late");
    mixer.registerSource("ready");
    mixer.submitFrame("ready", constantFrame(0.25));

    expect(mixer.mixNextFrame()[0]).toBeCloseTo(0.25);
    expect(mixer.getStats().underruns).toBe(1);
  });

  it("bounds source queues by dropping stale frames instead of growing latency", () => {
    const mixer = createMixer(2);
    mixer.registerSource("source");
    mixer.submitFrame("source", constantFrame(0.1));
    mixer.submitFrame("source", constantFrame(0.2));
    mixer.submitFrame("source", constantFrame(0.3));

    expect(mixer.getStats().queuedFrames).toBe(2);
    expect(mixer.getStats().droppedFrames).toBe(1);
    expect(mixer.mixNextFrame()[0]).toBeCloseTo(0.2);
  });

  it("rejects malformed frames instead of silently mixing them", () => {
    const mixer = createMixer();
    mixer.registerSource("source");

    expect(() => mixer.submitFrame("source", new Float32Array(19))).toThrow(/Expected 20/);
    const invalid = constantFrame(0);
    invalid[4] = Number.NaN;
    expect(() => mixer.submitFrame("source", invalid)).toThrow(/non-finite/);
  });

  it("rejects duplicate IDs and unknown sources", () => {
    const mixer = createMixer();
    mixer.registerSource("source");
    expect(() => mixer.registerSource("source")).toThrow(/already registered/);
    expect(() => mixer.submitFrame("missing", constantFrame(0))).toThrow(/Unknown audio source/);
  });
});
