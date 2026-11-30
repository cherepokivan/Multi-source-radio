export type AudioChannels = 1 | 2;

export interface MixerOptions {
  sampleRate: number;
  channels: AudioChannels;
  frameDurationMs?: number;
  maxPeak?: number;
  maxQueuedFrames?: number;
}

export interface SourceOptions {
  gain?: number;
  muted?: boolean;
}

export interface MixerStats {
  registeredSources: number;
  queuedFrames: number;
  underruns: number;
  droppedFrames: number;
  clippedSamples: number;
  peakBeforeLimiter: number;
  peakOutput: number;
}

interface SourceState {
  gain: number;
  muted: boolean;
  queue: Float32Array[];
}

/**
 * A transport-independent, fixed-frame PCM mixer.
 *
 * Call submitFrame() as audio packets are decoded/normalized, then call
 * mixNextFrame() from a real-time scheduler. Missing source frames contribute
 * silence rather than blocking the other sources. The caller owns packet
 * jitter buffering and clock scheduling; this class owns source isolation,
 * queue bounds, sample-rate/channel conversion, summing and peak limiting.
 */
export class PcmAudioMixer {
  readonly sampleRate: number;
  readonly channels: AudioChannels;
  readonly frameDurationMs: number;
  readonly samplesPerChannel: number;
  readonly maxPeak: number;
  readonly maxQueuedFrames: number;

  private readonly sources = new Map<string, SourceState>();
  private underruns = 0;
  private droppedFrames = 0;
  private clippedSamples = 0;
  private peakBeforeLimiter = 0;
  private peakOutput = 0;

  constructor(options: MixerOptions) {
    const frameDurationMs = options.frameDurationMs ?? 20;
    const maxPeak = options.maxPeak ?? 0.98;
    const maxQueuedFrames = options.maxQueuedFrames ?? 3;

    if (!Number.isFinite(options.sampleRate) || options.sampleRate <= 0) {
      throw new RangeError("sampleRate must be a positive finite number");
    }
    if (options.channels !== 1 && options.channels !== 2) {
      throw new RangeError("channels must be 1 or 2");
    }
    if (!Number.isFinite(frameDurationMs) || frameDurationMs <= 0) {
      throw new RangeError("frameDurationMs must be a positive finite number");
    }
    if (!Number.isFinite(maxPeak) || maxPeak <= 0 || maxPeak > 1) {
      throw new RangeError("maxPeak must be in the range (0, 1]");
    }
    if (!Number.isInteger(maxQueuedFrames) || maxQueuedFrames < 1) {
      throw new RangeError("maxQueuedFrames must be a positive integer");
    }

    const frameSamples = (options.sampleRate * frameDurationMs) / 1000;
    if (!Number.isInteger(frameSamples)) {
      throw new RangeError("sampleRate and frameDurationMs must produce a whole sample count");
    }

    this.sampleRate = options.sampleRate;
    this.channels = options.channels;
    this.frameDurationMs = frameDurationMs;
    this.samplesPerChannel = frameSamples;
    this.maxPeak = maxPeak;
    this.maxQueuedFrames = maxQueuedFrames;
  }

  registerSource(id: string, options: SourceOptions = {}): void {
    this.assertSourceId(id);
    if (this.sources.has(id)) {
      throw new Error(`Audio source already registered: ${id}`);
    }

    const gain = options.gain ?? 1;
    this.assertGain(gain);
    this.sources.set(id, { gain, muted: options.muted ?? false, queue: [] });
  }

  removeSource(id: string): boolean {
    return this.sources.delete(id);
  }

  setSourceOptions(id: string, options: SourceOptions): void {
    const source = this.requireSource(id);
    if (options.gain !== undefined) {
      this.assertGain(options.gain);
      source.gain = options.gain;
    }
    if (options.muted !== undefined) {
      source.muted = options.muted;
    }
  }

  /**
   * Add one interleaved mono/stereo PCM frame. Input sample values are Float32
   * amplitudes; values outside [-1, 1] are accepted and caught by the limiter.
   * The frame must represent exactly frameDurationMs at its declared rate.
   */
  submitFrame(
    id: string,
    samples: Float32Array,
    inputSampleRate = this.sampleRate,
    inputChannels: AudioChannels = this.channels,
  ): void {
    const source = this.requireSource(id);
    if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
      throw new RangeError("inputSampleRate must be a positive finite number");
    }
    if (inputChannels !== 1 && inputChannels !== 2) {
      throw new RangeError("inputChannels must be 1 or 2");
    }

    const expectedSamples = (inputSampleRate * this.frameDurationMs) / 1000;
    if (!Number.isInteger(expectedSamples)) {
      throw new RangeError("inputSampleRate and frameDurationMs must produce a whole sample count");
    }
    if (samples.length !== expectedSamples * inputChannels) {
      throw new RangeError(
        `Expected ${expectedSamples * inputChannels} interleaved samples, received ${samples.length}`,
      );
    }
    for (let index = 0; index < samples.length; index += 1) {
      if (!Number.isFinite(samples[index])) {
        throw new TypeError(`Audio frame contains a non-finite sample at index ${index}`);
      }
    }

    const normalized = convertFrame(
      samples,
      inputChannels,
      inputSampleRate,
      this.sampleRate,
      this.channels,
      this.samplesPerChannel,
    );

    if (source.queue.length >= this.maxQueuedFrames) {
      source.queue.shift();
      this.droppedFrames += 1;
    }
    source.queue.push(normalized);
  }

  /** Mix one frame. Sources without a ready frame contribute silence. */
  mixNextFrame(): Float32Array {
    const output = new Float32Array(this.samplesPerChannel * this.channels);

    for (const source of this.sources.values()) {
      const frame = source.queue.shift();
      if (frame === undefined) {
        this.underruns += 1;
        continue;
      }
      if (source.muted || source.gain === 0) {
        continue;
      }

      for (let index = 0; index < output.length; index += 1) {
        const contribution = frame[index]! * source.gain;
        output[index] = output[index]! + contribution;
      }
    }

    let inputPeak = 0;
    for (let index = 0; index < output.length; index += 1) {
      inputPeak = Math.max(inputPeak, Math.abs(output[index]!));
    }
    this.peakBeforeLimiter = inputPeak;

    let outputPeak = 0;
    for (let index = 0; index < output.length; index += 1) {
      const value = output[index]!;
      if (Math.abs(value) > this.maxPeak) {
        output[index] = Math.sign(value) * this.maxPeak;
        this.clippedSamples += 1;
      }
      outputPeak = Math.max(outputPeak, Math.abs(output[index]!));
    }
    this.peakOutput = outputPeak;
    return output;
  }

  getStats(): MixerStats {
    let queuedFrames = 0;
    for (const source of this.sources.values()) {
      queuedFrames += source.queue.length;
    }
    return {
      registeredSources: this.sources.size,
      queuedFrames,
      underruns: this.underruns,
      droppedFrames: this.droppedFrames,
      clippedSamples: this.clippedSamples,
      peakBeforeLimiter: this.peakBeforeLimiter,
      peakOutput: this.peakOutput,
    };
  }

  private assertSourceId(id: string): void {
    if (id.trim().length === 0) {
      throw new TypeError("Audio source ID must not be empty");
    }
  }

  private assertGain(gain: number): void {
    if (!Number.isFinite(gain) || gain < 0 || gain > 8) {
      throw new RangeError("gain must be finite and between 0 and 8");
    }
  }

  private requireSource(id: string): SourceState {
    const source = this.sources.get(id);
    if (source === undefined) {
      throw new Error(`Unknown audio source: ${id}`);
    }
    return source;
  }
}

function convertFrame(
  input: Float32Array,
  inputChannels: AudioChannels,
  inputRate: number,
  outputRate: number,
  outputChannels: AudioChannels,
  outputSamplesPerChannel: number,
): Float32Array {
  const inputSamplesPerChannel = input.length / inputChannels;
  const output = new Float32Array(outputSamplesPerChannel * outputChannels);

  for (let outputIndex = 0; outputIndex < outputSamplesPerChannel; outputIndex += 1) {
    const sourcePosition = Math.min(
      (outputIndex * inputRate) / outputRate,
      Math.max(0, inputSamplesPerChannel - 1),
    );
    const lowerIndex = Math.floor(sourcePosition);
    const upperIndex = Math.min(lowerIndex + 1, inputSamplesPerChannel - 1);
    const fraction = sourcePosition - lowerIndex;

    const leftLower = input[lowerIndex * inputChannels]!;
    const leftUpper = input[upperIndex * inputChannels]!;
    const left = leftLower + (leftUpper - leftLower) * fraction;
    const right =
      inputChannels === 2
        ? input[lowerIndex * inputChannels + 1]! +
          (input[upperIndex * inputChannels + 1]! - input[lowerIndex * inputChannels + 1]!) * fraction
        : left;

    if (outputChannels === 1) {
      output[outputIndex] = inputChannels === 2 ? (left + right) / 2 : left;
    } else {
      output[outputIndex * 2] = left;
      output[outputIndex * 2 + 1] = right;
    }
  }

  return output;
}
