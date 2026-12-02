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
