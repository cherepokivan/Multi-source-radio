import { performance } from "node:perf_hooks";
import type { RtpPacket } from "werift";

export interface RtpJitterBufferOptions {
  /** Hold the initial burst until this many packets arrive, or the startup delay expires. */
  initialPackets?: number;
  startupDelayMs?: number;
  /** Skip a gap immediately when the number of missing packets exceeds this window. */
  maxReorderPackets?: number;
  /** Maximum time to wait for an expected sequence number before declaring loss. */
  maxDelayMs?: number;
  /** Hard bound on queued packets per input stream. */
  maxBufferedPackets?: number;
}

export interface OrderedRtpPacket {
  packet: RtpPacket;
  /** Number of RTP sequence numbers skipped immediately before this packet. */
  missingPackets: number;
}

export interface RtpJitterBufferStats {
  bufferedPackets: number;
  reorderedPackets: number;
  duplicatePackets: number;
  latePackets: number;
  lostPackets: number;
  overflowPackets: number;
}

interface BufferedPacket {
  packet: RtpPacket;
  receivedAt: number;
}

const DEFAULT_INITIAL_PACKETS = 2;
const DEFAULT_STARTUP_DELAY_MS = 40;
const DEFAULT_MAX_REORDER_PACKETS = 4;
const DEFAULT_MAX_DELAY_MS = 40;
const DEFAULT_MAX_BUFFERED_PACKETS = 128;

/**
 * A small, time-bounded RTP sequence reorder queue. It does not decode Opus or
 * infer media duration; consumers use each ordered packet's RTP timestamp to
 * decide how much audio, if any, must be concealed before decoding it.
 */
export class RtpJitterBuffer {
  private readonly packets = new Map<number, BufferedPacket>();
  private readonly recentDelivered = new Set<number>();
  private readonly recentDeliveryOrder: number[] = [];
  private readonly initialPackets: number;
  private readonly startupDelayMs: number;
  private readonly maxReorderPackets: number;
  private readonly maxDelayMs: number;
  private readonly maxBufferedPackets: number;

  private firstSequence: number | undefined;
  private firstReceivedAt: number | undefined;
  private expectedSequence: number | undefined;
  private highestSeenSequence: number | undefined;
  private gapSince: number | undefined;
  private pendingMissingPackets = 0;
  private started = false;
  private reorderedPackets = 0;
  private duplicatePackets = 0;
  private latePackets = 0;
  private lostPackets = 0;
  private overflowPackets = 0;

  constructor(options: RtpJitterBufferOptions = {}) {
    this.initialPackets = options.initialPackets ?? DEFAULT_INITIAL_PACKETS;
    this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    this.maxReorderPackets = options.maxReorderPackets ?? DEFAULT_MAX_REORDER_PACKETS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxBufferedPackets = options.maxBufferedPackets ?? DEFAULT_MAX_BUFFERED_PACKETS;

    if (!Number.isInteger(this.initialPackets) || this.initialPackets < 1) {
      throw new RangeError("initialPackets must be a positive integer");
    }
    if (!Number.isFinite(this.startupDelayMs) || this.startupDelayMs < 0) {
      throw new RangeError("startupDelayMs must be a non-negative finite number");
    }
    if (!Number.isInteger(this.maxReorderPackets) || this.maxReorderPackets < 0) {
      throw new RangeError("maxReorderPackets must be a non-negative integer");
    }
    if (!Number.isFinite(this.maxDelayMs) || this.maxDelayMs < 0) {
      throw new RangeError("maxDelayMs must be a non-negative finite number");
    }
    if (!Number.isInteger(this.maxBufferedPackets) || this.maxBufferedPackets < this.initialPackets) {
      throw new RangeError("maxBufferedPackets must be an integer at least as large as initialPackets");
    }
  }

  push(packet: RtpPacket, receivedAt = performance.now()): "accepted" | "duplicate" | "late" | "overflow" {
    const sequenceNumber = packet.header.sequenceNumber;
    if (!Number.isInteger(sequenceNumber) || sequenceNumber < 0 || sequenceNumber > 0xffff) {
      throw new RangeError("RTP sequence number must be an integer between 0 and 65535");
    }
    if (this.packets.has(sequenceNumber) || this.recentDelivered.has(sequenceNumber)) {
      this.duplicatePackets += 1;
      return "duplicate";
    }
    if (this.started && this.expectedSequence !== undefined && sequenceDifference(sequenceNumber, this.expectedSequence) < 0) {
      this.latePackets += 1;
      return "late";
    }
    if (this.packets.size >= this.maxBufferedPackets) {
      this.overflowPackets += 1;
      return "overflow";
    }

    if (this.highestSeenSequence !== undefined) {
      const differenceFromHighest = sequenceDifference(sequenceNumber, this.highestSeenSequence);
      if (differenceFromHighest < 0) {
        this.reorderedPackets += 1;
      } else if (differenceFromHighest > 0) {
        this.highestSeenSequence = sequenceNumber;
      }
    } else {
      this.highestSeenSequence = sequenceNumber;
    }

    this.packets.set(sequenceNumber, { packet, receivedAt });
    if (this.firstSequence === undefined) {
      this.firstSequence = sequenceNumber;
      this.firstReceivedAt = receivedAt;
    }
    return "accepted";
  }

  /** Release packets in sequence order, declaring a gap only after bounded wait. */
  drain(now = performance.now()): OrderedRtpPacket[] {
    if (!this.started) {
      if (this.packets.size === 0) {
        return [];
      }
      const primingExpired = now - (this.firstReceivedAt ?? now) >= this.startupDelayMs;
      if (this.packets.size < this.initialPackets && !primingExpired) {
        return [];
      }
      this.startAtOldestBufferedPacket();
    }

    const ready: OrderedRtpPacket[] = [];
    while (this.expectedSequence !== undefined && ready.length < this.maxBufferedPackets) {
      const current = this.packets.get(this.expectedSequence);
      if (current !== undefined) {
        this.packets.delete(this.expectedSequence);
        this.rememberDelivered(this.expectedSequence);
        ready.push({ packet: current.packet, missingPackets: this.pendingMissingPackets });
        this.pendingMissingPackets = 0;
        this.expectedSequence = (this.expectedSequence + 1) & 0xffff;
        this.gapSince = undefined;
        continue;
      }

      const next = this.findNearestFuturePacket();
      if (next === undefined) {
        this.gapSince = undefined;
        break;
      }
      if (this.gapSince === undefined) {
        this.gapSince = Math.min(...next.candidates.map((candidate) => candidate.receivedAt));
      }
      const gapExpired = now - this.gapSince >= this.maxDelayMs;
      if (next.distance > this.maxReorderPackets || gapExpired) {
        this.expectedSequence = next.sequenceNumber;
        this.pendingMissingPackets += next.distance;
        this.lostPackets += next.distance;
        this.gapSince = undefined;
        continue;
      }
      break;
    }
    return ready;
  }

  getStats(): RtpJitterBufferStats {
    return {
      bufferedPackets: this.packets.size,
      reorderedPackets: this.reorderedPackets,
      duplicatePackets: this.duplicatePackets,
      latePackets: this.latePackets,
      lostPackets: this.lostPackets,
      overflowPackets: this.overflowPackets,
    };
  }

  private startAtOldestBufferedPacket(): void {
    const anchor = this.firstSequence;
    if (anchor === undefined) {
      return;
    }
    let oldestSequence = anchor;
    let oldestOffset = Number.POSITIVE_INFINITY;
    for (const sequenceNumber of this.packets.keys()) {
      const offset = sequenceDifference(sequenceNumber, anchor);
      if (offset < oldestOffset) {
        oldestOffset = offset;
        oldestSequence = sequenceNumber;
      }
    }
    this.expectedSequence = oldestSequence;
    this.started = true;
  }

  private findNearestFuturePacket():
    | { sequenceNumber: number; distance: number; candidates: BufferedPacket[] }
    | undefined {
    if (this.expectedSequence === undefined) {
      return undefined;
    }
    let nearestSequence: number | undefined;
    let nearestDistance = Number.POSITIVE_INFINITY;
    const candidates: BufferedPacket[] = [];
    for (const [sequenceNumber, buffered] of this.packets) {
      const distance = sequenceDifference(sequenceNumber, this.expectedSequence);
      if (distance > 0) {
        candidates.push(buffered);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestSequence = sequenceNumber;
        }
      }
    }
    return nearestSequence === undefined
      ? undefined
      : { sequenceNumber: nearestSequence, distance: nearestDistance, candidates };
  }

  private rememberDelivered(sequenceNumber: number): void {
    this.recentDelivered.add(sequenceNumber);
    this.recentDeliveryOrder.push(sequenceNumber);
    if (this.recentDeliveryOrder.length > this.maxBufferedPackets) {
      const expired = this.recentDeliveryOrder.shift();
      if (expired !== undefined) {
        this.recentDelivered.delete(expired);
      }
    }
  }
}

/** Signed modular difference suitable for bounded RTP sequence windows. */
function sequenceDifference(sequenceNumber: number, reference: number): number {
  return ((sequenceNumber - reference + 0x8000) & 0xffff) - 0x8000;
}
