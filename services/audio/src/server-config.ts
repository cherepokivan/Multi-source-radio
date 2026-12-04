export interface AudioBackendConfig {
  api: {
    host: string;
    port: number;
    allowedOrigins: string[];
  };
  icecast: {
    host: string;
    port: number;
    tls: boolean;
  };
  channels: Array<{
    channelId: string;
    mountpoint: string;
    bitrate: number;
    maxSources: number;
  }>;
}

/** Parse non-secret runtime settings. Passwords and admin tokens are supplied only through the process environment. */
export function parseAudioBackendConfig(text: string): AudioBackendConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new TypeError(`Audio backend config is not valid JSON: ${messageOf(error)}`);
  }
  if (!isRecord(value)) throw new TypeError("Audio backend config must be a JSON object");
  assertOnlyKeys(value, "config", ["api", "icecast", "channels"]);

  const apiInput = value.api === undefined ? {} : value.api;
  if (!isRecord(apiInput)) throw new TypeError("api must be an object");
  assertOnlyKeys(apiInput, "api", ["host", "port", "allowedOrigins"]);
  const icecastInput = value.icecast;
  if (!isRecord(icecastInput)) throw new TypeError("icecast must be an object");
  assertOnlyKeys(icecastInput, "icecast", ["host", "port", "tls"]);
  if (!Array.isArray(value.channels) || value.channels.length === 0) {
    throw new TypeError("channels must be a non-empty array");
  }

  const api = {
    host: optionalString(apiInput.host, "api.host", "127.0.0.1"),
    port: optionalInteger(apiInput.port, "api.port", 8787, 1, 65_535),
    allowedOrigins: optionalStringArray(apiInput.allowedOrigins, "api.allowedOrigins"),
  };
  const icecast = {
    host: requiredString(icecastInput.host, "icecast.host"),
    port: optionalInteger(icecastInput.port, "icecast.port", 8_000, 1, 65_535),
    tls: optionalBoolean(icecastInput.tls, "icecast.tls", false),
  };
  const channelIds = new Set<string>();
  const mountpoints = new Set<string>();
  const channels = value.channels.map((item, index) => {
    if (!isRecord(item)) throw new TypeError(`channels[${index}] must be an object`);
    assertOnlyKeys(item, `channels[${index}]`, ["channelId", "mountpoint", "bitrate", "maxSources"]);
    const channelId = requiredString(item.channelId, `channels[${index}].channelId`);
    const mountpoint = requiredString(item.mountpoint, `channels[${index}].mountpoint`);
    if (channelIds.has(channelId)) throw new TypeError(`Duplicate channelId: ${channelId}`);
    if (mountpoints.has(mountpoint)) throw new TypeError(`Duplicate Icecast mountpoint: ${mountpoint}`);
    if (!mountpoint.startsWith("/") || mountpoint === "/admin" || mountpoint.startsWith("/admin/") || /[\r\n?#\u0000]/.test(mountpoint)) {
      throw new TypeError(`channels[${index}].mountpoint must be an absolute public mount path`);
    }
    channelIds.add(channelId);
    mountpoints.add(mountpoint);
    return {
      channelId,
      mountpoint,
      bitrate: optionalInteger(item.bitrate, `channels[${index}].bitrate`, 96_000, 6_000, 510_000),
      maxSources: optionalInteger(item.maxSources, `channels[${index}].maxSources`, 32, 1, 1_024),
    };
  });

  return { api, icecast, channels };
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${path} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, path: string, fallback: string): string {
  return value === undefined ? fallback : requiredString(value, path);
}

function optionalInteger(value: unknown, path: string, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${path} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function optionalBoolean(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${path} must be a boolean`);
  return value;
}

function optionalStringArray(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new TypeError(`${path} must be an array of non-empty strings`);
  }
  return [...value];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(value: Record<string, unknown>, path: string, allowedKeys: string[]): void {
  const allowed = new Set(allowedKeys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new TypeError(`${path} contains unsupported field '${unknown}'`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
