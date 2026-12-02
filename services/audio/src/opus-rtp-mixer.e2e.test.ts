import { describe, expect, it, vi } from "vitest";
import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
} from "werift";
import { OpusRtpMixer } from "./opus-rtp-mixer";

const timeoutMs = 20_000;

async function negotiate(offerer: RTCPeerConnection, answerer: RTCPeerConnection): Promise<void> {
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

async function waitUntil(predicate: () => boolean, label: string, maxWaitMs = 8_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("OpusRtpMixer real WebRTC loopback", () => {
  it(
    "carries source RTP through the server mix and recovers injected reorder and loss",
    async () => {
      const sourcePeer = new RTCPeerConnection();
      const serverInPeer = new RTCPeerConnection();
      const serverOutPeer = new RTCPeerConnection();
      const listenerPeer = new RTCPeerConnection();
      const bridge = await OpusRtpMixer.create();
      const sourceCodec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
      let receivedTrack: MediaStreamTrack<"audio"> | undefined;
      let detachInput: (() => void) | undefined;
      let detachOutput: (() => void) | undefined;
      let receiveUnsubscribe: (() => void) | undefined;
      let restoreInputImpairment: (() => void) | undefined;
      let sourceTimer: ReturnType<typeof setInterval> | undefined;

      try {
        const sourceTrack = new MediaStreamTrack({
          kind: "audio",
          codec: new RTCRtpCodecParameters({
            mimeType: "audio/OPUS",
            clockRate: 48_000,
            channels: 2,
            payloadType: 111,
          }),
        });
        const outputTrack = new MediaStreamTrack({ kind: "audio" });
        sourcePeer.addTrack(sourceTrack);
        detachOutput = bridge.attachOutputTrack(outputTrack, 111);
        serverOutPeer.addTrack(outputTrack);

        let resolveInput!: () => void;
        let rejectInput!: (error: unknown) => void;
        const inputBound = new Promise<void>((resolve, reject) => {
          resolveInput = resolve;
          rejectInput = reject;
        });
        serverInPeer.ontrack = (event) => {
          void bridge.attachInputTrack("loopback-source", event.track as MediaStreamTrack<"audio">)
            .then(() => {
              detachInput = () => bridge.removeInputSource("loopback-source");
              resolveInput();
            })
            .catch(rejectInput);
        };

        const receivedPackets: RtpPacket[] = [];
        listenerPeer.ontrack = (event) => {
          receivedTrack = event.track as MediaStreamTrack<"audio">;
          const subscription = receivedTrack.onReceiveRtp.subscribe((packet) => {
            receivedPackets.push(packet);
          });
          receiveUnsubscribe = subscription.unSubscribe;
        };

        await negotiate(sourcePeer, serverInPeer);
        await negotiate(serverOutPeer, listenerPeer);
        await waitUntil(
          () => [sourcePeer, serverInPeer, serverOutPeer, listenerPeer].every((peer) => peer.connectionState === "connected"),
          "all four ICE/DTLS peer connections",
        );
        await inputBound;

        const pcm = new Float32Array(1_920);
        for (let index = 0; index < 960; index += 1) {
          const sample = 0.3 * Math.sin((2 * Math.PI * 440 * index) / 48_000);
          pcm[index * 2] = sample;
          pcm[index * 2 + 1] = sample;
        }
        const payload = Buffer.from(sourceCodec.encodeFloat32(pcm));
        let sequenceNumber = 1;
        let timestamp = 0;
        const sendSourceFrame = () => {
          sourceTrack.writeRtp(
            new RtpPacket(
              new RtpHeader({
                version: 2,
                marker: false,
                payloadType: 111,
                sequenceNumber,
                timestamp,
                ssrc: 1234,
              }),
              Buffer.from(payload),
            ),
          );
          sequenceNumber = (sequenceNumber + 1) & 0xffff;
          timestamp = (timestamp + 960) >>> 0;
        };
        sendSourceFrame();
        sendSourceFrame();
        await waitUntil(() => bridge.getStats().jitter.bufferedPackets >= 2, "two source RTP packets at the bridge");
        bridge.mixNextRtpPacket();

        const pushToJitterBuffer = bridge.pushInputRtpPacket.bind(bridge);
        let observedPackets = 0;
        let delayedPacket: { sourceId: string; packet: RtpPacket } | undefined;
        let deliberatelyDroppedPackets = 0;
        const impairment = vi.spyOn(bridge, "pushInputRtpPacket").mockImplementation((sourceId, packet) => {
          const packetIndex = observedPackets;
          observedPackets += 1;
          if (packetIndex === 0) {
            delayedPacket = { sourceId, packet };
            return false;
          }
          if (packetIndex === 1 && delayedPacket !== undefined) {
            const laterPacketAccepted = pushToJitterBuffer(sourceId, packet);
            const delayedPacketAccepted = pushToJitterBuffer(delayedPacket.sourceId, delayedPacket.packet);
            delayedPacket = undefined;
            return laterPacketAccepted && delayedPacketAccepted;
          }
          if (packetIndex === 2) {
            deliberatelyDroppedPackets += 1;
            return false;
          }
          return pushToJitterBuffer(sourceId, packet);
        });
        restoreInputImpairment = () => impairment.mockRestore();

        sourceTimer = setInterval(sendSourceFrame, 20);

        bridge.start();
        await waitUntil(() => {
          const jitter = bridge.getStats().jitter;
          return jitter.reorderedPackets >= 1 && jitter.lostPackets >= 1 && jitter.concealedSamples >= 960;
        }, "injected RTP reorder and loss to reach PLC recovery");
        await waitUntil(() => receivedPackets.length >= 5, "five listener RTP packets");
        bridge.stop();
        clearInterval(sourceTimer);
        sourceTimer = undefined;
        restoreInputImpairment();
        restoreInputImpairment = undefined;

        expect(receivedTrack?.kind).toBe("audio");
        expect(receivedPackets.length).toBeGreaterThanOrEqual(5);
        expect(receivedPackets[0]!.payload.byteLength).toBeGreaterThan(0);
        expect(bridge.getStats().schedulerRunning).toBe(false);
        expect(bridge.getStats().schedulerErrors).toBe(0);
        expect(deliberatelyDroppedPackets).toBe(1);
        expect(bridge.getStats().jitter).toMatchObject({
          reorderedPackets: 1,
          lostPackets: 1,
          concealedSamples: 960,
        });
        for (let index = 1; index < 5; index += 1) {
          expect((receivedPackets[index]!.header.timestamp - receivedPackets[index - 1]!.header.timestamp) >>> 0).toBe(960);
        }
      } finally {
        if (sourceTimer !== undefined) {
          clearInterval(sourceTimer);
        }
        restoreInputImpairment?.();
        bridge.stop();
        receiveUnsubscribe?.();
        detachInput?.();
        detachOutput?.();
        bridge.close();
        sourceCodec.free();
        await Promise.all([
          sourcePeer.close(),
          serverInPeer.close(),
          serverOutPeer.close(),
          listenerPeer.close(),
        ]);
      }
    },
    timeoutMs,
  );
});


describe("OpusRtpMixer multi-source WebRTC loopback", () => {
  it(
    "sums two independent source peers into the same listener frame",
    async () => {
      const sourcePeerA = new RTCPeerConnection();
      const sourcePeerB = new RTCPeerConnection();
      const serverInPeerA = new RTCPeerConnection();
      const serverInPeerB = new RTCPeerConnection();
      const serverOutPeer = new RTCPeerConnection();
      const listenerPeer = new RTCPeerConnection();
      const bridge = await OpusRtpMixer.create();
      const sourceCodecA = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
      const sourceCodecB = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
      const outputDecoder = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2 });
      const inputDetachers: Array<() => void> = [];
      const receivedPackets: RtpPacket[] = [];
      const decodedFrames: Float32Array[] = [];
      let receivedTrack: MediaStreamTrack<"audio"> | undefined;
      let receiveUnsubscribe: (() => void) | undefined;
      let detachOutput: (() => void) | undefined;
      let sourceTimer: ReturnType<typeof setInterval> | undefined;
      let listenerDecodeError: unknown;

      let boundInputs = 0;
      let resolveInputs!: () => void;
      let rejectInputs!: (error: unknown) => void;
      const inputsBound = new Promise<void>((resolve, reject) => {
        resolveInputs = resolve;
        rejectInputs = reject;
      });
      const bindInput = (sourceId: string, track: MediaStreamTrack<"audio">) => {
        void bridge.attachInputTrack(sourceId, track)
          .then((detach) => {
            inputDetachers.push(detach);
            boundInputs += 1;
            if (boundInputs === 2) {
              resolveInputs();
            }
          })
          .catch(rejectInputs);
      };

      try {
        const makeSourceTrack = () => new MediaStreamTrack({
          kind: "audio",
          codec: new RTCRtpCodecParameters({
            mimeType: "audio/OPUS",
            clockRate: 48_000,
            channels: 2,
            payloadType: 111,
          }),
        });
        const sourceTrackA = makeSourceTrack();
        const sourceTrackB = makeSourceTrack();
        const outputTrack = new MediaStreamTrack({ kind: "audio" });
        sourcePeerA.addTrack(sourceTrackA);
        sourcePeerB.addTrack(sourceTrackB);
        detachOutput = bridge.attachOutputTrack(outputTrack, 111);
        serverOutPeer.addTrack(outputTrack);
        serverInPeerA.ontrack = (event) => bindInput("source-400hz", event.track as MediaStreamTrack<"audio">);
        serverInPeerB.ontrack = (event) => bindInput("source-800hz", event.track as MediaStreamTrack<"audio">);
        listenerPeer.ontrack = (event) => {
          receivedTrack = event.track as MediaStreamTrack<"audio">;
          const subscription = receivedTrack.onReceiveRtp.subscribe((packet) => {
            receivedPackets.push(packet);
            try {
              decodedFrames.push(outputDecoder.decodeFloat(packet.payload));
            } catch (error) {
              listenerDecodeError = error;
            }
          });
          receiveUnsubscribe = subscription.unSubscribe;
        };

        await Promise.all([
          negotiate(sourcePeerA, serverInPeerA),
          negotiate(sourcePeerB, serverInPeerB),
          negotiate(serverOutPeer, listenerPeer),
        ]);
        const peers = [sourcePeerA, sourcePeerB, serverInPeerA, serverInPeerB, serverOutPeer, listenerPeer];
        await waitUntil(() => peers.every((peer) => peer.connectionState === "connected"), "six connected WebRTC peers");
        await inputsBound;

        const encodeTone = (codec: OpusFrameCodec, frequencyHz: number): Buffer => {
          const pcm = new Float32Array(codec.frameSize * codec.channels);
          for (let sampleIndex = 0; sampleIndex < codec.frameSize; sampleIndex += 1) {
            const sample = 0.18 * Math.sin((2 * Math.PI * frequencyHz * sampleIndex) / 48_000);
            for (let channel = 0; channel < codec.channels; channel += 1) {
              pcm[sampleIndex * codec.channels + channel] = sample;
            }
          }
          return Buffer.from(codec.encodeFloat32(pcm));
        };
        const payloadA = encodeTone(sourceCodecA, 400);
        const payloadB = encodeTone(sourceCodecB, 800);
        const createSender = (track: MediaStreamTrack<"audio">, payload: Buffer, ssrc: number) => {
          let sequenceNumber = 1;
          let timestamp = 0;
          return () => {
            track.writeRtp(
              new RtpPacket(
                new RtpHeader({
                  version: 2,
                  marker: false,
                  payloadType: 111,
                  sequenceNumber,
                  timestamp,
                  ssrc,
                }),
                Buffer.from(payload),
              ),
            );
            sequenceNumber = (sequenceNumber + 1) & 0xffff;
            timestamp = (timestamp + 960) >>> 0;
          };
        };
        const sendSourceA = createSender(sourceTrackA, payloadA, 4_001);
        const sendSourceB = createSender(sourceTrackB, payloadB, 8_002);
        for (let frame = 0; frame < 2; frame += 1) {
          sendSourceA();
          sendSourceB();
        }

        await waitUntil(() => bridge.getStats().jitter.bufferedPackets >= 4, "two initial RTP packets from each source");
        expect(bridge.getStats().inputSources).toBe(2);
        bridge.mixNextRtpPacket();
        await waitUntil(() => decodedFrames.length >= 1, "one decoded mixed listener frame");

        const mixedFrame = decodedFrames[0]!;
        expect(listenerDecodeError).toBeUndefined();
        expect(receivedTrack?.kind).toBe("audio");
        expect(mixedFrame).toHaveLength(1_920);
        const amplitudeAt = (frequencyHz: number): number => {
          let real = 0;
          let imaginary = 0;
          for (let sampleIndex = 0; sampleIndex < mixedFrame.length / 2; sampleIndex += 1) {
            const sample = (mixedFrame[sampleIndex * 2]! + mixedFrame[sampleIndex * 2 + 1]!) / 2;
            const angle = (2 * Math.PI * frequencyHz * sampleIndex) / 48_000;
            real += sample * Math.cos(angle);
            imaginary += sample * Math.sin(angle);
          }
          return (2 * Math.hypot(real, imaginary)) / (mixedFrame.length / 2);
        };
        expect(amplitudeAt(400)).toBeGreaterThan(0.03);
        expect(amplitudeAt(800)).toBeGreaterThan(0.03);

        sourceTimer = setInterval(() => {
          sendSourceA();
          sendSourceB();
        }, 20);
        bridge.start();
        await waitUntil(() => receivedPackets.length >= 5, "five shared listener RTP packets");
        bridge.stop();
        clearInterval(sourceTimer);
        sourceTimer = undefined;
        expect(bridge.getStats().inputSources).toBe(2);
        expect(bridge.getStats().schedulerErrors).toBe(0);
      } finally {
        if (sourceTimer !== undefined) {
          clearInterval(sourceTimer);
        }
        bridge.stop();
        receiveUnsubscribe?.();
        for (const detach of inputDetachers) {
          detach();
        }
        detachOutput?.();
        bridge.close();
        sourceCodecA.free();
        sourceCodecB.free();
        outputDecoder.free();
        await Promise.all([
          sourcePeerA.close(),
          sourcePeerB.close(),
          serverInPeerA.close(),
          serverInPeerB.close(),
          serverOutPeer.close(),
          listenerPeer.close(),
        ]);
      }
    },
    timeoutMs,
  );
});
