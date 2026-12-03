import { createDecoder, createEncoder } from "libopus-wasm";

type Encoder = Awaited<ReturnType<typeof createEncoder>>;
type Decoder = Awaited<ReturnType<typeof createDecoder>>;

export type OpusSampleRate = 8_000 | 12_000 | 16_000 | 24_000 | 48_000;
export type OpusChannels = 1 | 2;

export interface OpusFrameCodecOptions {
  sampleRate?: OpusSampleRate;
  channels?: OpusChannels;
  bitrate?: number;
}

/**
 * One stateful raw-Opus encoder/decoder pair. Create one pair per stream; Opus
 * decoder history must not be shared across independent audio sources.
 */
export class OpusFrameCodec {
  readonly sampleRate: OpusSampleRate;
  readonly channels: OpusChannels;
  readonly frameSize: number;

  private isFreed = false;
  private decoder: Decoder;

  private constructor(
    private readonly encoder: Encoder,
    decoder: Decoder,
  ) {
    this.decoder = decoder;
    this.sampleRate = encoder.sampleRate as OpusSampleRate;
    this.channels = encoder.channels as OpusChannels;
    this.frameSize = encoder.frameSize;
  }

  static async create(options: OpusFrameCodecOptions = {}): Promise<OpusFrameCodec> {
    const sampleRate = options.sampleRate ?? 48_000;
    const channels = options.channels ?? 1;
    if (options.bitrate !== undefined && (!Number.isInteger(options.bitrate) || options.bitrate < 6_000 || options.bitrate > 510_000)) {
      throw new RangeError("bitrate must be an integer between 6000 and 510000 bits per second");
    }
    const encoder = await createEncoder({ sampleRate, channels });
    try {
      if (options.bitrate !== undefined) {
        encoder.setBitrate(options.bitrate);
      }
      const decoder = await createDecoder({ sampleRate, channels });
      return new OpusFrameCodec(encoder, decoder);
    } catch (error) {
      encoder.free();
      throw error;
    }
  }

  encodeFloat32(frame: Float32Array, frameSize = this.frameSize): Uint8Array {
    this.assertOpen();
    const expectedLength = frameSize * this.channels;
    if (frame.length !== expectedLength) {
      throw new RangeError(`Expected ${expectedLength} interleaved PCM samples, received ${frame.length}`);
    }

    const pcm = new Int16Array(frame.length);
    for (let index = 0; index < frame.length; index += 1) {
      const sample = frame[index]!;
      if (!Number.isFinite(sample)) {
        throw new TypeError(`PCM frame contains a non-finite sample at index ${index}`);
      }
      const limited = Math.max(-1, Math.min(1, sample));
      pcm[index] = Math.round(limited * 32_767);
    }
    return this.encoder.encode(pcm, { frameSize });
  }

  /** Encoder delay in samples per channel, for container metadata such as OpusHead. */
  getLookaheadSamples(): number {
    this.assertOpen();
    return this.encoder.getLookahead();
  }

  setBitrate(bitrate: number): void {
    this.assertOpen();
    if (!Number.isInteger(bitrate) || bitrate < 6_000 || bitrate > 510_000) {
      throw new RangeError("bitrate must be an integer between 6000 and 510000 bits per second");
    }
    this.encoder.setBitrate(bitrate);
  }

  /** Decode one raw Opus packet to interleaved Float32 PCM. */
  decodeFloat(packet: Uint8Array): Float32Array {
    this.assertOpen();
    if (packet.byteLength === 0) {
      throw new RangeError("Opus packet must not be empty; use concealLostPacket() for loss");
    }
    return this.decoder.decodeFloat(packet);
  }

  /** Ask libopus to conceal one missing packet at the given samples per channel. */
  concealLostPacket(frameSize = this.frameSize): Float32Array {
    this.assertOpen();
    return this.decoder.decodeFloat(null, { frameSize });
  }

  async resetDecoder(): Promise<void> {
    this.assertOpen();
    const replacement = await createDecoder({ sampleRate: this.sampleRate, channels: this.channels });
    const previous = this.decoder;
    this.decoder = replacement;
    previous.free();
  }

  free(): void {
    if (this.isFreed) {
      return;
    }
    this.isFreed = true;
    this.encoder.free();
    this.decoder.free();
  }

  private assertOpen(): void {
    if (this.isFreed) {
      throw new Error("OpusFrameCodec has been freed");
    }
  }
}
