import { OpusFrameCodec } from "@multi-source-radio/audio-codec";
import { IcecastSourceClient, type IcecastSourceClientOptions } from "./icecast-source-client";
import { OggOpusMuxer } from "./ogg-opus-muxer";

export interface IcecastOpusOutputOptions extends IcecastSourceClientOptions {
  bitrate?: number;
  onError?: (error: Error) => void;
}

/** Encodes already-mixed PCM frames and publishes one Ogg Opus stream to Icecast. */
export class IcecastOpusOutput {
  readonly bitrate: number;
  private closed = false;

  private constructor(
    private readonly codec: OpusFrameCodec,
    private readonly muxer: OggOpusMuxer,
    private readonly source: IcecastSourceClient,
    bitrate: number,
    private readonly onError?: IcecastOpusOutputOptions["onError"],
  ) {
    this.bitrate = bitrate;
  }

  static async connect(options: IcecastOpusOutputOptions): Promise<IcecastOpusOutput> {
    const bitrate = options.bitrate ?? 96_000;
    if (!Number.isInteger(bitrate) || bitrate < 6_000 || bitrate > 510_000) {
      throw new RangeError("bitrate must be an integer between 6000 and 510000 bits per second");
    }

    const codec = await OpusFrameCodec.create({ sampleRate: 48_000, channels: 2, bitrate });
    const muxer = new OggOpusMuxer({
      channels: 2,
      inputSampleRate: 48_000,
      preSkipSamples: codec.getLookaheadSamples(),
    });
    const source = new IcecastSourceClient(options);
    const output = new IcecastOpusOutput(codec, muxer, source, bitrate, options.onError);
    try {
      await source.connect();
      for (const page of muxer.initialPages()) {
        source.write(page);
      }
      return output;
    } catch (error) {
      source.close();
      codec.free();
      throw error;
    }
  }

  /** Encode and publish one 20 ms, 48 kHz stereo mixed PCM frame. */
  pushMixedFrame(frame: Float32Array): void {
    if (this.closed) {
      throw new Error("Icecast Opus output is closed");
    }
    if (frame.length !== 1_920) {
      throw new RangeError(`Expected a 20 ms stereo frame of 1920 samples, received ${frame.length}`);
    }
    try {
      const packet = this.codec.encodeFloat32(frame, 960);
      this.source.write(this.muxer.audioPage(packet, 960));
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.onError?.(normalized);
      throw normalized;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.source.close();
    this.codec.free();
  }
}
