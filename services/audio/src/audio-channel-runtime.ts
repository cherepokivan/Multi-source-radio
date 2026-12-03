import type { SourceOptions } from "@multi-source-radio/audio-core";
import type { OpusChannels } from "@multi-source-radio/audio-codec";
import { MediaStreamTrack } from "werift";
import { IcecastOpusOutput, type IcecastOpusOutputOptions } from "./icecast-opus-output";
import { OpusRtpMixer, type OpusRtpMixerOptions, type OpusRtpMixerStats } from "./opus-rtp-mixer";

export interface AudioChannelRuntimeOptions {
  channelId: string;
  icecast: IcecastOpusOutputOptions;
  maxSources?: number;
  jitterBuffer?: OpusRtpMixerOptions["jitterBuffer"];
  onInputError?: OpusRtpMixerOptions["onInputError"];
  onSchedulerError?: OpusRtpMixerOptions["onSchedulerError"];
}

/** One channel owns one server-side mix and exactly one Icecast source mount. */
export class AudioChannelRuntime {
  private readonly sourceDetach = new Map<string, () => void>();
  private readonly maxSources: number;
  private closed = false;

  private constructor(
    readonly channelId: string,
    private readonly mixer: OpusRtpMixer,
    private readonly output: IcecastOpusOutput,
    maxSources: number,
  ) {
    this.maxSources = maxSources;
  }

  static async connect(options: AudioChannelRuntimeOptions): Promise<AudioChannelRuntime> {
    if (!options.channelId.trim()) {
      throw new TypeError("channelId must not be empty");
    }
    const maxSources = options.maxSources ?? 32;
    if (!Number.isInteger(maxSources) || maxSources < 1) {
      throw new RangeError("maxSources must be a positive integer");
    }

    const output = await IcecastOpusOutput.connect(options.icecast);
    try {
      const mixer = await OpusRtpMixer.create({
        ...(options.jitterBuffer === undefined ? {} : { jitterBuffer: options.jitterBuffer }),
        ...(options.onInputError === undefined ? {} : { onInputError: options.onInputError }),
        ...(options.onSchedulerError === undefined ? {} : { onSchedulerError: options.onSchedulerError }),
        onMixedPcmFrame: (frame) => output.pushMixedFrame(frame),
      });
      const channel = new AudioChannelRuntime(options.channelId, mixer, output, maxSources);
      channel.start();
      return channel;
    } catch (error) {
      output.close();
      throw error;
    }
  }

  get sourceCount(): number {
    return this.sourceDetach.size;
  }

  get stats(): OpusRtpMixerStats {
    return this.mixer.getStats();
  }

  /** Attach one independently negotiated WebRTC Opus input track to this channel. */
  async attachSource(sourceId: string, track: MediaStreamTrack<"audio">): Promise<() => void> {
    this.assertOpen();
    if (!sourceId.trim()) {
      throw new TypeError("sourceId must not be empty");
    }
    if (this.sourceDetach.has(sourceId)) {
      throw new Error(`Audio source already exists in channel '${this.channelId}': ${sourceId}`);
    }
    if (this.sourceDetach.size >= this.maxSources) {
      throw new Error(`Channel '${this.channelId}' reached its ${this.maxSources}-source limit`);
    }
    const detachFromMixer = await this.mixer.attachInputTrack(sourceId, track);
    const onEnded = () => { this.removeSource(sourceId); };
    const detach = () => {
      track.removeEventListener("ended", onEnded);
      detachFromMixer();
    };
    this.sourceDetach.set(sourceId, detach);
    track.addEventListener("ended", onEnded, { once: true });
    if (track.stopped) this.removeSource(sourceId);
    return () => { this.removeSource(sourceId); };
  }

  /** Update an individual source's server-side gain or mute state. */
  setSourceOptions(sourceId: string, options: SourceOptions): void {
    this.assertOpen();
    if (!this.sourceDetach.has(sourceId)) {
      throw new Error(`Unknown source '${sourceId}' in channel '${this.channelId}'`);
    }
    this.mixer.setInputSourceOptions(sourceId, options);
  }

  removeSource(sourceId: string): boolean {
    if (this.closed) return false;
    const detach = this.sourceDetach.get(sourceId);
    if (!detach) return false;
    this.sourceDetach.delete(sourceId);
    detach();
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const detach of this.sourceDetach.values()) detach();
    this.sourceDetach.clear();
    this.mixer.close();
    this.output.close();
  }

  private start(): void {
    this.mixer.start();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`Channel '${this.channelId}' is closed`);
    }
  }
}

export type ChannelSourceAudioChannels = OpusChannels;
