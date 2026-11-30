import { afterEach, describe, expect, it, vi } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import {
  MediaStreamTrack,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
  RtpReceivePacketType,
} from "werift";
import { OpusRtpMixer } from "./opus-rtp-mixer";

const resources: Array<() => void> = [];

function makeTrack(options: { payloadType: number; channels?: 1 | 2; remote?: boolean }): MediaStreamTrack<"audio"> {
  return new MediaStreamTrack({
    kind: "audio",
    remote: options.remote ?? false,
    codec: new RTCRtpCodecParameters({
      mimeType: "audio/opus",
      clockRate: 48_000,
      channels: options.channels ?? 1,
      payloadType: options.payloadType,
    }),
  });
}

function makeTonePacket(payloadType = 111): Promise<RtpPacket> {
  return OpusFrameCodec.create({ sampleRate: 48_000, channels: 1 }).then((codec) => {
    resources.push(() => codec.free());
    const pcm = new Float32Array(960);
    for (let index = 0; index < pcm.length; index += 1) {
      pcm[index] = 0.3 * Math.sin((2 * Math.PI * 440 * index) / 48_000);
    }
    return new RtpPacket(
      new RtpHeader({
        version: 2,
        payloadType,
        sequenceNumber: 1,
        timestamp: 0,
        ssrc: 22,
      }),
      Buffer.from(codec.encodeFloat32(pcm)),
    );
  });
}

afterEach(() => {
  for (const dispose of resources.splice(0)) {
    dispose();
  }
});

describe("OpusRtpMixer", () => {
  it("decodes incoming Opus RTP, mixes PCM, and publishes a new Opus RTP packet", async () => {
    const bridge = await OpusRtpMixer.create();
    resources.push(() => bridge.close());
    const incoming = makeTrack({ payloadType: 111, channels: 1, remote: true });
    const outgoing = makeTrack({ payloadType: 103 });
    const monitor = outgoing.clone();
    resources.push(() => monitor.stop());

    const outputPackets: RtpPacket[] = [];
    const listener = monitor.onReceiveRtp.subscribe((packet) => outputPackets.push(packet));
    resources.push(() => listener.unSubscribe());

    await bridge.attachInputTrack("phone-mic", incoming);
    bridge.attachOutputTrack(outgoing, 103);
    incoming.applyIncomingRtp(await makeTonePacket(111));

    const mixedPacket = bridge.mixNextRtpPacket();

    expect(mixedPacket.header.payloadType).toBe(103);
    expect(mixedPacket.payload.byteLength).toBeGreaterThan(0);
    expect(outputPackets).toHaveLength(1);
    expect(outputPackets[0]!.header.payloadType).toBe(103);
    expect(outputPackets[0]!.header.ssrc).toBe(mixedPacket.header.ssrc);
    expect(bridge.getStats().inputSources).toBe(1);
    expect(bridge.getStats().mixer.queuedFrames).toBe(0);

    const decoder = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
    resources.push(() => decoder.free());
    const decoded = decoder.decodeFloat(outputPackets[0]!.payload);
    expect(decoded).toHaveLength(1_920);
    expect(decoded.some((sample) => Math.abs(sample) > 0.01)).toBe(true);
  });

  it("mixes two independent incoming RTP sources into one output packet", async () => {
    const bridge = await OpusRtpMixer.create();
    resources.push(() => bridge.close());
    const firstInput = makeTrack({ payloadType: 111, remote: true });
    const secondInput = makeTrack({ payloadType: 112, remote: true });
    const output = makeTrack({ payloadType: 109 });
    const monitor = output.clone();
    resources.push(() => monitor.stop());
    const outputPackets: RtpPacket[] = [];
    const subscription = monitor.onReceiveRtp.subscribe((packet) => outputPackets.push(packet));
    resources.push(() => subscription.unSubscribe());

    await bridge.attachInputTrack("phone-a", firstInput);
    await bridge.attachInputTrack("soundboard-b", secondInput);
    bridge.attachOutputTrack(output, 109);
    firstInput.applyIncomingRtp(await makeTonePacket(111));
    secondInput.applyIncomingRtp(await makeTonePacket(112));

    expect(bridge.getStats().inputSources).toBe(2);
    expect(bridge.getStats().mixer.queuedFrames).toBe(2);
    bridge.mixNextRtpPacket();

    expect(outputPackets).toHaveLength(1);
    expect(outputPackets[0]!.header.payloadType).toBe(109);
    expect(bridge.getStats().mixer.queuedFrames).toBe(0);
  });

  it("ignores padding and RTP packets with a non-negotiated payload type", async () => {
    const bridge = await OpusRtpMixer.create();
    resources.push(() => bridge.close());
    const incoming = makeTrack({ payloadType: 111, remote: true });
    await bridge.attachInputTrack("voice", incoming);
    const validPacket = await makeTonePacket(111);

    incoming.applyIncomingRtp(
      new RtpPacket(
        new RtpHeader({ ...validPacket.header, payloadType: 111 }),
        validPacket.payload,
      ),
      undefined,
      { type: RtpReceivePacketType.padding },
    );
    incoming.applyIncomingRtp(
      new RtpPacket(
        new RtpHeader({ ...validPacket.header, payloadType: 112 }),
        validPacket.payload,
      ),
    );

    expect(bridge.getStats().mixer.queuedFrames).toBe(0);
    expect(bridge.getStats().decodeErrors).toBe(0);
  });

  it("isolates malformed Opus packets and releases input codecs when detached", async () => {
    const onInputError = vi.fn();
    const bridge = await OpusRtpMixer.create({ onInputError });
    resources.push(() => bridge.close());
    const incoming = makeTrack({ payloadType: 111, remote: true });
    const detach = await bridge.attachInputTrack("voice", incoming);

    incoming.applyIncomingRtp(
      new RtpPacket(
        new RtpHeader({ payloadType: 111, sequenceNumber: 1, timestamp: 0, ssrc: 22 }),
        Buffer.alloc(0),
      ),
    );

    expect(onInputError).toHaveBeenCalledOnce();
    expect(bridge.getStats().decodeErrors).toBe(1);
    detach();
    detach();
    expect(bridge.getStats().inputSources).toBe(0);
  });

  it("writes to listeners using each negotiated Opus payload type", async () => {
    const bridge = await OpusRtpMixer.create();
    resources.push(() => bridge.close());
    const first = makeTrack({ payloadType: 97 });
    const second = makeTrack({ payloadType: 121 });
    const firstMonitor = first.clone();
    const secondMonitor = second.clone();
    resources.push(() => firstMonitor.stop(), () => secondMonitor.stop());
    const received: number[] = [];
    const firstSubscription = firstMonitor.onReceiveRtp.subscribe((packet) => received.push(packet.header.payloadType));
    const secondSubscription = secondMonitor.onReceiveRtp.subscribe((packet) => received.push(packet.header.payloadType));
    resources.push(() => firstSubscription.unSubscribe(), () => secondSubscription.unSubscribe());

    bridge.attachOutputTrack(first, 97);
    bridge.attachOutputTrack(second, 121);
    bridge.mixNextRtpPacket();

    expect(received).toEqual([97, 121]);
    expect(bridge.getStats().outputErrors).toBe(0);
  });
});
