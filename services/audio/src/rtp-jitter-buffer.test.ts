import { describe, expect, it } from "vitest";
import { RtpHeader, RtpPacket } from "werift";
import { RtpJitterBuffer } from "./rtp-jitter-buffer";

function packet(sequenceNumber: number, timestamp = sequenceNumber * 960): RtpPacket {
  return new RtpPacket(
    new RtpHeader({ version: 2, payloadType: 111, sequenceNumber, timestamp: timestamp >>> 0, ssrc: 7 }),
    Buffer.from([0xf8, 0xff, 0xfe]),
  );
}

describe("RtpJitterBuffer", () => {
  it("primes with a short startup window and releases an initially reordered pair in sequence", () => {
    const buffer = new RtpJitterBuffer({ initialPackets: 2, startupDelayMs: 40 });
    buffer.push(packet(102, 960), 0);
    buffer.push(packet(101, 0), 5);

    const ready = buffer.drain(5);

    expect(ready.map((entry) => entry.packet.header.sequenceNumber)).toEqual([101, 102]);
    expect(ready.map((entry) => entry.missingPackets)).toEqual([0, 0]);
    expect(buffer.getStats()).toMatchObject({ reorderedPackets: 1, lostPackets: 0, bufferedPackets: 0 });
  });

  it("waits briefly for an out-of-order packet and recovers without declaring loss", () => {
    const buffer = new RtpJitterBuffer({ maxDelayMs: 40 });
    buffer.push(packet(10, 0), 0);
    buffer.push(packet(11, 960), 0);
    expect(buffer.drain(0).map((entry) => entry.packet.header.sequenceNumber)).toEqual([10, 11]);

    buffer.push(packet(13, 2_880), 20);
    expect(buffer.drain(20)).toEqual([]);
    buffer.push(packet(12, 1_920), 35);

    expect(buffer.drain(35).map((entry) => entry.packet.header.sequenceNumber)).toEqual([12, 13]);
    expect(buffer.getStats().lostPackets).toBe(0);
  });

  it("declares a missing sequence after the bounded wait and annotates the next packet", () => {
    const buffer = new RtpJitterBuffer({ maxDelayMs: 40 });
    buffer.push(packet(10, 0), 0);
    buffer.push(packet(11, 960), 0);
    buffer.drain(0);
    buffer.push(packet(13, 2_880), 20);

    expect(buffer.drain(59)).toEqual([]);
    const ready = buffer.drain(60);

    expect(ready).toHaveLength(1);
    expect(ready[0]!.packet.header.sequenceNumber).toBe(13);
    expect(ready[0]!.missingPackets).toBe(1);
    expect(buffer.getStats().lostPackets).toBe(1);
  });

  it("skips a gap larger than the reorder window immediately", () => {
    const buffer = new RtpJitterBuffer({ maxDelayMs: 40, maxReorderPackets: 4 });
    buffer.push(packet(10, 0), 0);
    buffer.push(packet(11, 960), 0);
    buffer.drain(0);
    buffer.push(packet(17, 6_720), 20);

    const ready = buffer.drain(20);

    expect(ready.map((entry) => entry.packet.header.sequenceNumber)).toEqual([17]);
    expect(ready[0]!.missingPackets).toBe(5);
    expect(buffer.getStats().lostPackets).toBe(5);
  });

  it("handles sequence wrap and drops duplicate or already-late packets", () => {
    const buffer = new RtpJitterBuffer({ initialPackets: 2 });
    buffer.push(packet(0, 960), 0);
    buffer.push(packet(0xffff, 0), 1);

    expect(buffer.drain(1).map((entry) => entry.packet.header.sequenceNumber)).toEqual([0xffff, 0]);
    expect(buffer.push(packet(0, 960), 2)).toBe("duplicate");
    expect(buffer.push(packet(0xfffe, 0xffff_ff00), 3)).toBe("late");
    expect(buffer.getStats()).toMatchObject({ duplicatePackets: 1, latePackets: 1 });
  });

  it("releases a single initial packet once the startup delay expires", () => {
    const buffer = new RtpJitterBuffer({ initialPackets: 2, startupDelayMs: 40 });
    buffer.push(packet(9, 0), 10);

    expect(buffer.drain(49)).toEqual([]);
    expect(buffer.drain(50).map((entry) => entry.packet.header.sequenceNumber)).toEqual([9]);
  });

  it("rejects packets beyond the configured hard queue bound", () => {
    const buffer = new RtpJitterBuffer({ initialPackets: 2, maxBufferedPackets: 2 });
    expect(buffer.push(packet(1), 0)).toBe("accepted");
    expect(buffer.push(packet(2), 1)).toBe("accepted");
    expect(buffer.push(packet(3), 2)).toBe("overflow");
    expect(buffer.getStats()).toMatchObject({ bufferedPackets: 2, overflowPackets: 1 });
  });
});
