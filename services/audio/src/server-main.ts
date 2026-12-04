import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { AudioBackendServer } from "./audio-backend-server";
import { AudioChannelRegistry } from "./audio-channel-registry";
import { parseAudioBackendConfig } from "./server-config";

export async function runAudioBackend(): Promise<void> {
  const configPath = process.env.MSR_AUDIO_CONFIG_FILE;
  if (!configPath) throw new Error("MSR_AUDIO_CONFIG_FILE must point to the non-secret audio server JSON config");
  const sourcePassword = process.env.ICECAST_SOURCE_PASSWORD;
  if (!sourcePassword) throw new Error("ICECAST_SOURCE_PASSWORD is required; keep it server-side");
  const adminToken = process.env.AUDIO_ADMIN_TOKEN;
  if (!adminToken || adminToken.length < 32) throw new Error("AUDIO_ADMIN_TOKEN must contain at least 32 characters of random secret material");

  const configText = await readFile(configPath, "utf8");
  const config = parseAudioBackendConfig(configText);
  const registry = await AudioChannelRegistry.connect({
    channels: config.channels.map((channel) => ({
      channelId: channel.channelId,
      maxSources: channel.maxSources,
      icecast: {
        host: config.icecast.host,
        port: config.icecast.port,
        tls: config.icecast.tls,
        mountpoint: channel.mountpoint,
        username: "source",
        password: sourcePassword,
        bitrate: channel.bitrate,
      },
    })),
  });

  let backend: AudioBackendServer;
  try {
    backend = new AudioBackendServer({
      registry,
      adminToken,
      allowedOrigins: config.api.allowedOrigins,
      host: config.api.host,
      port: config.api.port,
    });
    const address = await backend.listen();
    console.info(`Audio API listening on http://${formatHost(address.address)}:${address.port}`);
    for (const channel of config.channels) {
      console.info(`Channel '${channel.channelId}' is mixed server-side and published to Icecast mount ${channel.mountpoint}`);
    }
  } catch (error) {
    registry.close();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`Received ${signal}; stopping audio API and Icecast sources`);
    await backend.close();
    registry.close();
  };
  const onSigint = () => { void shutdown("SIGINT").catch(reportFatal); };
  const onSigterm = () => { void shutdown("SIGTERM").catch(reportFatal); };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function reportFatal(error: unknown): void {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void runAudioBackend().catch(reportFatal);
}
