import { createHash, randomBytes } from "node:crypto";
import type { SourceOptions } from "@multi-source-radio/audio-core";
import type { MediaStreamTrack } from "werift";
import { AudioChannelRuntime, type AudioChannelRuntimeOptions } from "./audio-channel-runtime";

export type AudioSourceType =
  | "android-microphone"
  | "android-soundboard"
  | "browser-microphone"
  | "browser-soundboard"
  | "obs"
  | "external";

export interface AudioChannelHandle {
  readonly channelId: string;
  readonly sourceCount: number;
  attachSource(sourceId: string, track: MediaStreamTrack<"audio">): Promise<() => void>;
  setSourceOptions(sourceId: string, options: SourceOptions): void;
  removeSource(sourceId: string): boolean;
  close(): void;
}

export type AudioChannelRuntimeFactory = (options: AudioChannelRuntimeOptions) => Promise<AudioChannelHandle>;

export interface IssueSourceTokenRequest {
  channelId: string;
  sourceId: string;
  name: string;
  type: AudioSourceType;
}

export interface IssuedSourceToken {
  token: string;
  expiresAt: string;
}

export interface ConnectedAudioSource extends IssueSourceTokenRequest {
  status: "connected";
  connectedAt: string;
}

export interface AudioChannelRegistryOptions {
  channels: AudioChannelRuntimeOptions[];
  sourceTokenTtlMs?: number;
  createRuntime?: AudioChannelRuntimeFactory;
  now?: () => number;
}

interface TokenRecord extends IssueSourceTokenRequest {
  expiresAtMs: number;
  key: string;
}

interface ActiveSource {
  info: ConnectedAudioSource;
  track: MediaStreamTrack<"audio">;
  onEnded: () => void;
}

const DEFAULT_TOKEN_TTL_MS = 60_000;
const MAX_TOKEN_TTL_MS = 10 * 60_000;
const SOURCE_TYPES = new Set<AudioSourceType>([
  "android-microphone",
  "android-soundboard",
  "browser-microphone",
  "browser-soundboard",
  "obs",
  "external",
]);

/**
 * Owns isolated channel runtimes and one-use, short-lived source credentials.
 * This is an internal service primitive, not an HTTP or WebSocket server.
 */
export class AudioChannelRegistry {
  private readonly channels = new Map<string, { runtime: AudioChannelHandle; mountpoint: string; maxSources: number }>();
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly reservedSourceKeys = new Set<string>();
  private readonly activeSources = new Map<string, ActiveSource>();
  private readonly now: () => number;
  private closed = false;

  private constructor(now: () => number, private readonly sourceTokenTtlMs: number) {
    this.now = now;
  }

  static async connect(options: AudioChannelRegistryOptions): Promise<AudioChannelRegistry> {
    validateChannelConfigs(options.channels);
    const ttl = options.sourceTokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    if (!Number.isInteger(ttl) || ttl < 1_000 || ttl > MAX_TOKEN_TTL_MS) {
      throw new RangeError(`sourceTokenTtlMs must be between 1000 and ${MAX_TOKEN_TTL_MS}`);
    }

    const registry = new AudioChannelRegistry(options.now ?? Date.now, ttl);
    const createRuntime = options.createRuntime ?? ((runtimeOptions) => AudioChannelRuntime.connect(runtimeOptions));
    try {
      for (const channelOptions of options.channels) {
        const runtime = await createRuntime(channelOptions);
        if (runtime.channelId !== channelOptions.channelId) {
          runtime.close();
          throw new Error(`Runtime channel id mismatch for '${channelOptions.channelId}'`);
        }
        registry.channels.set(channelOptions.channelId, {
          runtime,
          mountpoint: channelOptions.icecast.mountpoint,
          maxSources: channelOptions.maxSources ?? 32,
        });
      }
      return registry;
    } catch (error) {
      registry.close();
      throw error;
    }
  }

  get channelCount(): number {
    return this.channels.size;
  }

  get channelIds(): string[] {
    return [...this.channels.keys()];
  }

  /** Validate a token without consuming it; intended for a signaling handshake before SDP arrives. */
  inspectSourceToken(token: string): IssueSourceTokenRequest | undefined {
    if (this.closed || !token || token.length > 256) return undefined;
    this.pruneExpiredTokens();
    const record = this.tokens.get(hashToken(token));
    if (!record || record.expiresAtMs <= this.now()) return undefined;
    return {
      channelId: record.channelId,
      sourceId: record.sourceId,
      name: record.name,
      type: record.type,
    };
  }

  issueSourceToken(request: IssueSourceTokenRequest, ttlMs?: number): IssuedSourceToken {
    this.assertOpen();
    this.pruneExpiredTokens();
    validateSourceRequest(request);
    const channel = this.channels.get(request.channelId);
    if (!channel) throw new Error(`Unknown audio channel: ${request.channelId}`);
    const ttl = ttlMs ?? this.sourceTokenTtlMs;
    if (!Number.isInteger(ttl) || ttl < 1_000 || ttl > MAX_TOKEN_TTL_MS) {
      throw new RangeError(`Source token TTL must be between 1000 and ${MAX_TOKEN_TTL_MS} ms`);
    }

    const key = sourceKey(request.channelId, request.sourceId);
    if (this.reservedSourceKeys.has(key) || this.activeSources.has(key)) {
      throw new Error(`Audio source id is already reserved in channel '${request.channelId}': ${request.sourceId}`);
    }
    const channelReservations = [...this.reservedSourceKeys].filter((sourceKey) => sourceKey.startsWith(`${request.channelId}\u0000`)).length;
    const channelSources = [...this.activeSources.keys()].filter((sourceKey) => sourceKey.startsWith(`${request.channelId}\u0000`)).length;
    if (channelReservations + channelSources >= channel.maxSources) {
      throw new Error(`Channel '${request.channelId}' reached its ${channel.maxSources}-source limit`);
    }

    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const expiresAtMs = this.now() + ttl;
    this.tokens.set(hash, { ...request, key, expiresAtMs });
    this.reservedSourceKeys.add(key);
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Consume a token once and attach its independently negotiated WebRTC track. */
  async attachSource(token: string, track: MediaStreamTrack<"audio">): Promise<() => void> {
    this.assertOpen();
    if (!token || token.length > 256) throw new Error("Invalid or expired source token");
    const hash = hashToken(token);
    const record = this.tokens.get(hash);
    if (!record) throw new Error("Invalid or expired source token");
    this.tokens.delete(hash);
    if (record.expiresAtMs <= this.now()) {
      this.reservedSourceKeys.delete(record.key);
      throw new Error("Invalid or expired source token");
    }

    const channel = this.channels.get(record.channelId);
    if (!channel) {
      this.reservedSourceKeys.delete(record.key);
      throw new Error(`Unknown audio channel: ${record.channelId}`);
    }

    try {
      await channel.runtime.attachSource(record.sourceId, track);
      const info: ConnectedAudioSource = {
        channelId: record.channelId,
        sourceId: record.sourceId,
        name: record.name,
        type: record.type,
        status: "connected",
        connectedAt: new Date(this.now()).toISOString(),
      };
      const onEnded = () => { this.removeSource(record.channelId, record.sourceId); };
      this.activeSources.set(record.key, { info, track, onEnded });
      this.reservedSourceKeys.delete(record.key);
      track.addEventListener("ended", onEnded, { once: true });
      if (track.stopped) this.removeSource(record.channelId, record.sourceId);
      return () => { this.removeSource(record.channelId, record.sourceId); };
    } catch (error) {
      this.reservedSourceKeys.delete(record.key);
      throw error;
    }
  }

  revokeSourceToken(token: string): boolean {
    if (this.closed || !token || token.length > 256) return false;
    const hash = hashToken(token);
    const record = this.tokens.get(hash);
    if (!record) return false;
    this.tokens.delete(hash);
    this.reservedSourceKeys.delete(record.key);
    return true;
  }

  listSources(channelId: string): ConnectedAudioSource[] {
    this.assertOpen();
    if (!this.channels.has(channelId)) throw new Error(`Unknown audio channel: ${channelId}`);
    return [...this.activeSources.values()]
      .filter(({ info }) => info.channelId === channelId)
      .map(({ info }) => ({ ...info }));
  }

  setSourceOptions(channelId: string, sourceId: string, options: SourceOptions): void {
    this.assertOpen();
    const key = sourceKey(channelId, sourceId);
    const source = this.activeSources.get(key);
    if (!source) throw new Error(`Unknown active source '${sourceId}' in channel '${channelId}'`);
    this.channels.get(channelId)!.runtime.setSourceOptions(sourceId, options);
  }

  removeSource(channelId: string, sourceId: string): boolean {
    const key = sourceKey(channelId, sourceId);
    const source = this.activeSources.get(key);
    if (!source) return false;
    this.activeSources.delete(key);
    source.track.removeEventListener("ended", source.onEnded);
    this.channels.get(channelId)?.runtime.removeSource(sourceId);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [key, source] of this.activeSources) {
      source.track.removeEventListener("ended", source.onEnded);
      const [channelId, sourceId] = splitSourceKey(key);
      this.channels.get(channelId)?.runtime.removeSource(sourceId);
    }
    this.activeSources.clear();
    this.tokens.clear();
    this.reservedSourceKeys.clear();
    for (const { runtime } of this.channels.values()) runtime.close();
    this.channels.clear();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Audio channel registry is closed");
  }

  private pruneExpiredTokens(): void {
    const now = this.now();
    for (const [hash, record] of this.tokens) {
      if (record.expiresAtMs <= now) {
        this.tokens.delete(hash);
        this.reservedSourceKeys.delete(record.key);
      }
    }
  }
}

function validateChannelConfigs(channels: AudioChannelRuntimeOptions[]): void {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new TypeError("At least one audio channel must be configured");
  }
  const ids = new Set<string>();
  const destinations = new Set<string>();
  for (const channel of channels) {
    if (!channel.channelId.trim() || ids.has(channel.channelId)) {
      throw new Error(`Channel id must be non-empty and unique: '${channel.channelId}'`);
    }
    ids.add(channel.channelId);
    const mountpoint = channel.icecast.mountpoint;
    if (!mountpoint.startsWith("/") || mountpoint.length < 2) {
      throw new Error(`Channel '${channel.channelId}' must use an absolute Icecast mountpoint`);
    }
    const destination = `${channel.icecast.host.toLowerCase()}:${channel.icecast.port ?? 8000}${mountpoint}`;
    if (destinations.has(destination)) {
      throw new Error(`Icecast destination is already assigned to another channel: ${destination}`);
    }
    destinations.add(destination);
  }
}

function validateSourceRequest(request: IssueSourceTokenRequest): void {
  if (!request.channelId.trim() || request.channelId.length > 128) throw new TypeError("channelId must contain 1 to 128 characters");
  if (!request.sourceId.trim() || request.sourceId.length > 128) throw new TypeError("sourceId must contain 1 to 128 characters");
  if (request.channelId.includes("\u0000") || request.sourceId.includes("\u0000")) throw new TypeError("channelId and sourceId must not contain NUL characters");
  if (!request.name.trim() || request.name.length > 128) throw new TypeError("Source name must contain 1 to 128 characters");
  if (!SOURCE_TYPES.has(request.type)) throw new TypeError(`Unsupported audio source type: ${request.type}`);
}

function sourceKey(channelId: string, sourceId: string): string {
  return `${channelId}\u0000${sourceId}`;
}

function splitSourceKey(key: string): [string, string] {
  const split = key.indexOf("\u0000");
  return [key.slice(0, split), key.slice(split + 1)];
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
