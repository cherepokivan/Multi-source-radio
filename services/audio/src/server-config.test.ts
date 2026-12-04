import { describe, expect, it } from "vitest";
import { parseAudioBackendConfig } from "./server-config";

describe("parseAudioBackendConfig", () => {
  it("applies safe defaults and preserves separate channel mounts", () => {
    const config = parseAudioBackendConfig(JSON.stringify({
      icecast: { host: "127.0.0.1", port: 8_000 },
      channels: [
        { channelId: "main", mountpoint: "/main.opus" },
        { channelId: "backup", mountpoint: "/backup.opus", bitrate: 128_000, maxSources: 8 },
      ],
    }));
    expect(config).toEqual({
      api: { host: "127.0.0.1", port: 8_787, allowedOrigins: [] },
      icecast: { host: "127.0.0.1", port: 8_000, tls: false },
      channels: [
        { channelId: "main", mountpoint: "/main.opus", bitrate: 96_000, maxSources: 32 },
        { channelId: "backup", mountpoint: "/backup.opus", bitrate: 128_000, maxSources: 8 },
      ],
    });
  });

  it("rejects invalid or duplicate channels and reserved Icecast paths", () => {
    expect(() => parseAudioBackendConfig("not json")).toThrow("not valid JSON");
    expect(() => parseAudioBackendConfig(JSON.stringify({ icecast: { host: "127.0.0.1" }, channels: [] }))).toThrow("non-empty array");
    expect(() => parseAudioBackendConfig(JSON.stringify({
      icecast: { host: "127.0.0.1" },
      channels: [{ channelId: "main", mountpoint: "/same" }, { channelId: "main", mountpoint: "/other" }],
    }))).toThrow("Duplicate channelId");
    expect(() => parseAudioBackendConfig(JSON.stringify({
      icecast: { host: "127.0.0.1" },
      channels: [{ channelId: "main", mountpoint: "/admin/stats.xml" }],
    }))).toThrow("absolute public mount path");
    expect(() => parseAudioBackendConfig(JSON.stringify({
      icecast: { host: "127.0.0.1" },
      channels: [{ channelId: "main", mountpoint: "/main", bitrate: 0 }],
    }))).toThrow("bitrate must be an integer");
  });

  it("rejects secret fields in the JSON config", () => {
    expect(() => parseAudioBackendConfig(JSON.stringify({
      icecast: { host: "127.0.0.1", password: "ignored" },
      channels: [{ channelId: "main", mountpoint: "/main" }],
    }))).toThrow("unsupported field 'password'");
  });
});
