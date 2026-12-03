import { describe, expect, it } from "vitest";
import { MediaStreamTrack, RTCRtpCodecParameters } from "werift";
import type { AudioChannelRuntimeOptions } from "./audio-channel-runtime";
import { AudioChannelRegistry, type AudioChannelHandle } from "./audio-channel-registry";

class FakeRuntime implements AudioChannelHandle {
  readonly optionsBySource = new Map<string, { gain?: number; muted?: boolean }>();
  readonly attached = new Set<string>();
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
    this.optionsBySource.set(sourceId, options);
  }
  removeSource(sourceId: string): boolean { return this.attached.delete(sourceId); }
  close(): void { this.closed = true; this.attached.clear(); }
}

function channel(channelId: string, mountpoint: string): AudioChannelRuntimeOptions {
  return { channelId, icecast: { host: "127.0.0.1", port: 8000, mountpoint, password: "server-only" } };
}

function makeTrack(): MediaStreamTrack<"audio"> {
  return new MediaStreamTrack({
    kind: "audio",
    remote: true,
    codec: new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48_000, channels: 1, payloadType: 111 }),
  });
}

describe("AudioChannelRegistry", () => {
  it("isolates channel source IDs and server-side gain controls", async () => {
    const runtimes = new Map<string, FakeRuntime>();
    const registry = await AudioChannelRegistry.connect({
      channels: [channel("alpha", "/alpha.opus"), channel("beta", "/beta.opus")],
      createRuntime: async (options) => {
        const runtime = new FakeRuntime(options.channelId);
        runtimes.set(options.channelId, runtime);
        return runtime;
      },
    });
    const alphaToken = registry.issueSourceToken({ channelId: "alpha", sourceId: "phone-1", name: "Phone mic", type: "android-microphone" });
    const betaToken = registry.issueSourceToken({ channelId: "beta", sourceId: "phone-1", name: "Phone mic", type: "android-microphone" });
    const alphaTrack = makeTrack();
    await registry.attachSource(alphaToken.token, alphaTrack);
    await registry.attachSource(betaToken.token, makeTrack());

    expect(registry.channelIds).toEqual(["alpha", "beta"]);
    expect(registry.listSources("alpha").map(({ sourceId, name, status }) => ({ sourceId, name, status }))).toEqual([
      { sourceId: "phone-1", name: "Phone mic", status: "connected" },
    ]);
    registry.setSourceOptions("alpha", "phone-1", { gain: 0.4, muted: false });
    expect(runtimes.get("alpha")!.optionsBySource.get("phone-1")).toEqual({ gain: 0.4, muted: false });
    expect(runtimes.get("beta")!.optionsBySource.size).toBe(0);
    expect(() => registry.issueSourceToken({ channelId: "alpha", sourceId: "phone-1", name: "Duplicate", type: "external" })).toThrow(/already reserved/);

    alphaTrack.stop();
    expect(registry.listSources("alpha")).toHaveLength(0);
    expect(registry.listSources("beta")).toHaveLength(1);
    registry.close();
    expect(runtimes.get("alpha")!.closed).toBe(true);
    expect(runtimes.get("beta")!.closed).toBe(true);
  });

  it("consumes source credentials once and allows revoking an unused token", async () => {
    const runtime = new FakeRuntime("main");
    const registry = await AudioChannelRegistry.connect({
      channels: [channel("main", "/main.opus")],
      createRuntime: async () => runtime,
    });
    const token = registry.issueSourceToken({ channelId: "main", sourceId: "one", name: "One", type: "browser-microphone" });
    await registry.attachSource(token.token, makeTrack());
    await expect(registry.attachSource(token.token, makeTrack())).rejects.toThrow(/Invalid or expired/);
    const revoked = registry.issueSourceToken({ channelId: "main", sourceId: "two", name: "Two", type: "browser-soundboard" });
    expect(registry.revokeSourceToken(revoked.token)).toBe(true);
    expect(registry.revokeSourceToken(revoked.token)).toBe(false);
    await expect(registry.attachSource(revoked.token, makeTrack())).rejects.toThrow(/Invalid or expired/);
    registry.close();
  });

  it("rejects duplicate Icecast destinations before creating runtimes", async () => {
    let creates = 0;
    await expect(AudioChannelRegistry.connect({
      channels: [channel("alpha", "/same.opus"), channel("beta", "/same.opus")],
      createRuntime: async (options) => { creates += 1; return new FakeRuntime(options.channelId); },
    })).rejects.toThrow(/already assigned/);
    expect(creates).toBe(0);
  });

  it("expires unconsumed source credentials", async () => {
    let now = 1_800_000_000_000;
    const registry = await AudioChannelRegistry.connect({
      channels: [{ ...channel("main", "/main.opus"), maxSources: 1 }],
      sourceTokenTtlMs: 1_000,
      now: () => now,
      createRuntime: async () => new FakeRuntime("main"),
    });
    const token = registry.issueSourceToken({ channelId: "main", sourceId: "expires", name: "Temporary", type: "external" });
    expect(() => registry.issueSourceToken({ channelId: "main", sourceId: "another", name: "Blocked", type: "external" })).toThrow(/source limit/);
    now += 1_001;
    const available = registry.issueSourceToken({ channelId: "main", sourceId: "another", name: "Available", type: "external" });
    await expect(registry.attachSource(token.token, makeTrack())).rejects.toThrow(/Invalid or expired/);
    expect(registry.revokeSourceToken(available.token)).toBe(true);
    expect(() => registry.issueSourceToken({ channelId: "main", sourceId: "expires", name: "Reused", type: "external" })).not.toThrow();
    registry.close();
  });
});
