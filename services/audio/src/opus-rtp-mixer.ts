import { randomInt } from "node:crypto";
import { performance } from "node:perf_hooks";
import { OpusFrameCodec, type OpusChannels } from "@multi-source-radio/audio-codec";
import { PcmAudioMixer } from "@multi-source-radio/audio-core";
import {
  MediaStreamTrack,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
  RtpReceivePacketType,
} from "werift";

const OPUS_SAMPLE_RATE = 48_000;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_CHANNEL = (OPUS_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;

export interface OpusRtpMixerOptions {
  /** Called when a received RTP packet cannot be decoded. */
  onInputError?: (sourceId: string, error: unknown) => void;
  /** Called when one output track rejects a mixed packet. */
  onOutputError?: (error: unknown) => void;
  /** Called after the frame scheduler stops because a mix/encode step failed. */
  onSchedulerError?: (error: unknown) => void;
}

export interface OpusRtpMixerStats {
  inputSources: number;
  outputTracks: number;
  decodeErrors: number;
  outputErrors: number;
  schedulerRunning: boolean;
  schedulerErrors: number;
  lastSchedulerError?: string;
  mixer: ReturnType<PcmAudioMixer["getStats"]>;
}

interface InputSource {
  channels: OpusChannels;
  payloadType?: number;
  codec: OpusFrameCodec;
  assembler: PcmFrameAssembler;
  unsubscribeTrack?: () => void;
}

/**
 * Connects negotiated Opus RTP tracks to the shared PCM mixer and publishes
 * each mixed 20 ms frame as a fresh Opus RTP packet. The caller owns WebRTC
 * negotiation and starts/stops the real-time scheduler with start()/stop().
 */
export class OpusRtpMixer {
  private readonly mixer = new PcmAudioMixer({
    sampleRate: OPUS_SAMPLE_RATE,
    channels: 2,
    frameDurationMs: FRAME_DURATION_MS,
  });
  private readonly inputSources = new Map<string, InputSource>();
  private readonly outputTracks = new Set<MediaStreamTrack<"audio">>();
  private readonly outputCodec: OpusFrameCodec;
  private readonly onInputError?: OpusRtpMixerOptions["onInputError"];
  private readonly onOutputError?: OpusRtpMixerOptions["onOutputError"];
  private readonly onSchedulerError?: OpusRtpMixerOptions["onSchedulerError"];
  private sequenceNumber = randomInt(0, 0x1_0000);
  private timestamp = randomInt(0, 0x1_0000_0000);
  private readonly ssrc = randomInt(1, 0x1_0000_0000);
  private decodeErrors = 0;
  private outputErrors = 0;
  private schedulerErrors = 0;
  private schedulerRunning = false;
  private schedulerTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSchedulerError?: string;
  private closed = false;

  private constructor(codec: OpusFrameCodec, options: OpusRtpMixerOptions) {
    this.outputCodec = codec;
    this.onInputError = options.onInputError;
    this.onOutputError = options.onOutputError;
    this.onSchedulerError = options.onSchedulerError;
  }

  static async create(options: OpusRtpMixerOptions = {}): Promise<OpusRtpMixer> {
    const codec = await OpusFrameCodec.create({ sampleRate: OPUS_SAMPLE_RATE, channels: 2 });
    return new OpusRtpMixer(codec, options);
  }

  /** Register one independently decoded Opus source. */
  async addInputSource(
    sourceId: string,
    options: { channels: OpusChannels; payloadType?: number },
  ): Promise<void> {
    this.assertOpen();
    if (this.inputSources.has(sourceId)) {
      throw new Error(`Audio source already registered: ${sourceId}`);
    }
    if (options.payloadType !== undefined && !isPayloadType(options.payloadType)) {
      throw new RangeError("payloadType must be an integer between 0 and 127");
    }

    const codec = await OpusFrameCodec.create({
      sampleRate: OPUS_SAMPLE_RATE,
      channels: options.channels,
    });
    try {
      this.assertOpen();
      this.mixer.registerSource(sourceId);
      const assembler = new PcmFrameAssembler(
        SAMPLES_PER_CHANNEL * options.channels,
        (frame) => this.mixer.submitFrame(sourceId, frame, OPUS_SAMPLE_RATE, options.channels),
      );
      this.inputSources.set(sourceId, {
        channels: options.channels,
        ...(options.payloadType === undefined ? {} : { payloadType: options.payloadType }),
        codec,
        assembler,
      });
    } catch (error) {
      codec.free();
      throw error;
    }
  }

  /**
   * Bind a received werift audio track. The track must expose negotiated Opus
   * codec parameters before it is attached.
   */
  async attachInputTrack(
    sourceId: string,
    track: MediaStreamTrack<"audio">,
  ): Promise<() => void> {
    this.assertOpen();
    if (track.kind !== "audio") {
      throw new TypeError("Input track must be audio");
    }
    const negotiatedCodec = track.codec;
    if (
      negotiatedCodec === undefined ||
      negotiatedCodec.mimeType.toLowerCase() !== "audio/opus" ||
      negotiatedCodec.clockRate !== OPUS_SAMPLE_RATE
    ) {
      throw new TypeError("Input track must have negotiated audio/opus at a 48000 Hz RTP clock rate");
    }
    const channels: OpusChannels = negotiatedCodec.channels === 1 ? 1 : 2;
    await this.addInputSource(sourceId, {
      channels,
      payloadType: negotiatedCodec.payloadType,
    });

    const subscription = track.onReceiveRtp.subscribe(
      (packet, _extensions, info) => {
        if (info?.type === RtpReceivePacketType.padding || info?.type === RtpReceivePacketType.retransmission) {
          return;
        }
        try {
          this.pushInputRtpPacket(sourceId, packet);
        } catch (error) {
          this.decodeErrors += 1;
          this.onInputError?.(sourceId, error);
        }
      },
      () => this.removeInputSource(sourceId),
    );

    const source = this.inputSources.get(sourceId)!;
    source.unsubscribeTrack = subscription.unSubscribe;
    return () => this.removeInputSource(sourceId);
  }

  /** Decode one received Opus RTP payload and enqueue complete 20 ms PCM frames. */
  pushInputRtpPacket(sourceId: string, packet: RtpPacket): boolean {
    this.assertOpen();
    const source = this.requireSource(sourceId);
    if (source.payloadType !== undefined && packet.header.payloadType !== source.payloadType) {
      return false;
    }
    if (packet.payload.byteLength === 0) {
      throw new RangeError("Opus RTP payload must not be empty");
    }

    const decoded = source.codec.decodeFloat(packet.payload);
    if (decoded.length % source.channels !== 0) {
      throw new RangeError("Decoded Opus frame is not aligned to the negotiated channel count");
    }
    source.assembler.push(decoded);
    return true;
  }

  /**
   * Bind an outgoing werift track. `payloadType` must be the dynamic payload
   * type negotiated for that peer; different listeners may use different values.
   */
  attachOutputTrack(
    track: MediaStreamTrack<"audio">,
    payloadType: number,
  ): () => void {
    this.assertOpen();
    if (track.kind !== "audio") {
      throw new TypeError("Output track must be audio");
    }
    if (!isPayloadType(payloadType)) {
      throw new RangeError("payloadType must be an integer between 0 and 127");
    }
    if (track.codec && track.codec.mimeType.toLowerCase() !== "audio/opus") {
      throw new TypeError("Output track codec must be audio/opus");
    }

    track.codec = new RTCRtpCodecParameters({
      mimeType: "audio/OPUS",
      clockRate: OPUS_SAMPLE_RATE,
      channels: 2,
      payloadType,
      ...(track.codec?.parameters === undefined ? {} : { parameters: track.codec.parameters }),
      rtcpFeedback: track.codec?.rtcpFeedback ?? [],
    });
    this.outputTracks.add(track);
    return () => this.outputTracks.delete(track);
  }

  /** Mix and encode one frame, then write it to each attached local track. */
  mixNextRtpPacket(): RtpPacket {
    this.assertOpen();
    const pcm = this.mixer.mixNextFrame();
    const encoded = this.outputCodec.encodeFloat32(pcm);
    const firstOutput = this.outputTracks.values().next().value;
    const packet = new RtpPacket(
      new RtpHeader({
        version: 2,
        marker: false,
        payloadType: firstOutput?.codec?.payloadType ?? 111,
        sequenceNumber: this.sequenceNumber,
        timestamp: this.timestamp,
        ssrc: this.ssrc,
      }),
      Buffer.from(encoded),
    );

    this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
    this.timestamp = (this.timestamp + SAMPLES_PER_CHANNEL) >>> 0;

    for (const track of this.outputTracks) {
      if (track.stopped) {
        continue;
      }
      try {
        track.writeRtp(packet.clone());
      } catch (error) {
        this.outputErrors += 1;
        this.onOutputError?.(error);
      }
    }
    return packet;
  }

  /** Start emitting one mixed Opus RTP frame on a drift-aware 20 ms cadence. */
  start(): void {
    this.assertOpen();
    if (this.schedulerRunning) {
      return;
    }
    this.schedulerRunning = true;
    let nextDeadline = performance.now() + FRAME_DURATION_MS;

    const tick = () => {
      this.schedulerTimer = undefined;
      if (!this.schedulerRunning || this.closed) {
        return;
      }
      try {
        this.mixNextRtpPacket();
      } catch (error) {
        this.schedulerErrors += 1;
        this.lastSchedulerError = error instanceof Error ? error.message : String(error);
        this.stop();
        this.onSchedulerError?.(error);
        return;
      }

      const now = performance.now();
      nextDeadline += FRAME_DURATION_MS;
      // Do not send a burst of catch-up frames after a delayed tick.
      if (nextDeadline <= now) {
        nextDeadline = now + FRAME_DURATION_MS;
      }
      this.schedulerTimer = setTimeout(tick, Math.max(0, nextDeadline - performance.now()));
    };

    this.schedulerTimer = setTimeout(tick, FRAME_DURATION_MS);
  }

  /** Stop the scheduler; the bridge may be started again unless it was closed. */
  stop(): void {
    this.schedulerRunning = false;
    if (this.schedulerTimer !== undefined) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
  }

  removeInputSource(sourceId: string): boolean {
    const source = this.inputSources.get(sourceId);
    if (source === undefined) {
      return false;
    }
    this.inputSources.delete(sourceId);
    source.unsubscribeTrack?.();
    this.mixer.removeSource(sourceId);
    source.codec.free();
    return true;
  }

  getStats(): OpusRtpMixerStats {
    return {
      inputSources: this.inputSources.size,
      outputTracks: this.outputTracks.size,
      decodeErrors: this.decodeErrors,
      outputErrors: this.outputErrors,
      schedulerRunning: this.schedulerRunning,
      schedulerErrors: this.schedulerErrors,
      ...(this.lastSchedulerError === undefined ? {} : { lastSchedulerError: this.lastSchedulerError }),
      mixer: this.mixer.getStats(),
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stop();
    for (const sourceId of [...this.inputSources.keys()]) {
      this.removeInputSource(sourceId);
    }
    this.outputTracks.clear();
    this.outputCodec.free();
  }

  private requireSource(sourceId: string): InputSource {
    const source = this.inputSources.get(sourceId);
    if (source === undefined) {
      throw new Error(`Unknown audio source: ${sourceId}`);
    }
    return source;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("OpusRtpMixer is closed");
    }
  }
}

/** Create a narrow adapter from a PCM fragment stream to fixed mixer frames. */
class PcmFrameAssembler {
  private readonly pending: Float32Array;
  private pendingLength = 0;

  constructor(
    private readonly frameLength: number,
    private readonly emit: (frame: Float32Array) => void,
  ) {
    this.pending = new Float32Array(frameLength);
  }

  push(samples: Float32Array): void {
    let sourceOffset = 0;
    while (sourceOffset < samples.length) {
      const count = Math.min(this.frameLength - this.pendingLength, samples.length - sourceOffset);
      this.pending.set(samples.subarray(sourceOffset, sourceOffset + count), this.pendingLength);
      sourceOffset += count;
      this.pendingLength += count;
      if (this.pendingLength === this.frameLength) {
        this.emit(this.pending.slice());
        this.pendingLength = 0;
      }
    }
  }
}

function isPayloadType(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 127;
}
