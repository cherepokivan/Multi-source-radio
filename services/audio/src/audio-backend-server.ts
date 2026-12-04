import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { RTCPeerConnection, type MediaStreamTrack } from "werift";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { SourceOptions } from "@multi-source-radio/audio-core";
import { AudioChannelRegistry, type AudioSourceType, type ConnectedAudioSource, type IssueSourceTokenRequest } from "./audio-channel-registry";

const API_PREFIX = "/v1";
const SIGNALING_PATH = `${API_PREFIX}/signaling`;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_SDP_BYTES = 48 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const OFFER_TIMEOUT_MS = 10_000;
const SOURCE_TIMEOUT_MS = 10_000;

export interface AudioBackendServerOptions {
  registry: AudioChannelRegistry;
  /** Long random server-to-server/admin secret. Never send this value to mobile/web clients. */
  adminToken: string;
  /** Browser Origin allowlist. Requests without Origin are allowed for native clients. */
  allowedOrigins?: string[];
  /** WebRTC configuration used for server-side ICE. Client ICE config is provisioned out-of-band. */
  rtcConfiguration?: ConstructorParameters<typeof RTCPeerConnection>[0];
  maxSignalingConnections?: number;
  host?: string;
  port?: number;
}

export interface AudioBackendAddress {
  address: string;
  family: string;
  port: number;
}

interface SignalSession {
  socket: WebSocket;
  token?: string;
  claim?: IssueSourceTokenRequest;
  peer?: RTCPeerConnection;
  detachSource?: () => void;
  sourceTrack?: MediaStreamTrack<"audio">;
  onTrackEnded?: () => void;
  sourceAttachStarted: boolean;
  answerSent: boolean;
  pendingSource?: ConnectedAudioSource;
  offerReceived: boolean;
  closing: boolean;
  authTimer: ReturnType<typeof setTimeout>;
}

interface JsonObject {
  [key: string]: unknown;
}

/** HTTP control API plus WebSocket signaling for independently negotiated WebRTC audio sources. */
export class AudioBackendServer {
  readonly httpServer: Server;
  private readonly wss: WebSocketServer;
  private readonly allowedOrigins: Set<string>;
  private readonly rtcConfiguration?: ConstructorParameters<typeof RTCPeerConnection>[0];
  private readonly sessions = new Set<SignalSession>();
  private readonly maxSignalingConnections: number;
  private readonly host: string;
  private readonly port: number;
  private started = false;
  private closed = false;

  constructor(private readonly options: AudioBackendServerOptions) {
    if (options.adminToken.length < 32) {
      throw new RangeError("adminToken must be at least 32 characters of random secret material");
    }
    this.allowedOrigins = new Set(options.allowedOrigins ?? []);
    for (const origin of this.allowedOrigins) {
      const parsed = new URL(origin);
      const secureOrigin = parsed.protocol === "https:";
      const localDevelopmentOrigin = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
      if (parsed.origin !== origin || (!secureOrigin && !localDevelopmentOrigin)) {
        throw new TypeError(`Allowed origin must be an exact HTTP(S) origin: ${origin}`);
      }
    }
    this.rtcConfiguration = options.rtcConfiguration;
    this.maxSignalingConnections = options.maxSignalingConnections ?? 128;
    if (!Number.isInteger(this.maxSignalingConnections) || this.maxSignalingConnections < 1) {
      throw new RangeError("maxSignalingConnections must be a positive integer");
    }
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.httpServer = createServer((request, response) => { void this.handleHttp(request, response); });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
    this.httpServer.on("upgrade", (request, socket, head) => {
      const url = safeUrl(request.url);
      if (url?.pathname !== SIGNALING_PATH || url.search !== "") {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      if (!this.isOriginAllowed(request.headers.origin)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      if (this.sessions.size >= this.maxSignalingConnections) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (webSocket) => {
        this.wss.emit("connection", webSocket, request);
      });
    });
    this.wss.on("connection", (socket) => this.handleSocket(socket));
  }

  async listen(): Promise<AudioBackendAddress> {
    if (this.closed) throw new Error("AudioBackendServer is closed");
    if (this.started) throw new Error("AudioBackendServer is already listening");
    this.started = true;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.httpServer.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.httpServer.off("error", onError);
        resolve();
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      this.httpServer.listen(this.port, this.host);
    });
    const address = this.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Audio backend did not bind to a TCP address");
    return { address: address.address, family: address.family, port: address.port };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const session of [...this.sessions]) this.closeSession(session, 1001, "Server shutting down");
    this.wss.close();
    if (!this.started || !this.httpServer.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.httpServer.close((error) => error ? reject(error) : resolve());
    });
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = safeUrl(request.url);
    if (!url) {
      sendJson(response, 400, { error: "invalid_url" });
      return;
    }
    const origin = request.headers.origin;
    if (!this.isOriginAllowed(origin)) {
      sendJson(response, 403, { error: "origin_not_allowed" });
      return;
    }
    if (origin) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      response.setHeader("Access-Control-Max-Age", "600");
    }
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    if (request.method === "GET" && url.pathname === `${API_PREFIX}/health`) {
      sendJson(response, 200, { status: "ok", apiVersion: 1, channels: this.options.registry.channelCount });
      return;
    }
    if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) {
      if (!this.isAdmin(request)) {
        sendJson(response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
        return;
      }
    }

    try {
      if (request.method === "GET" && url.pathname === `${API_PREFIX}/channels`) {
        sendJson(response, 200, {
          apiVersion: 1,
          channels: this.options.registry.channelIds.map((channelId) => ({
            id: channelId,
            sourceCount: this.options.registry.listSources(channelId).length,
          })),
        });
        return;
      }

      const sourceTokenMatch = url.pathname.match(/^\/v1\/channels\/([^/]+)\/source-tokens$/);
      if (sourceTokenMatch && request.method === "POST") {
        const channelId = decodeSegment(sourceTokenMatch[1]!);
        const body = await readJson(request);
        const sourceId = stringField(body, "sourceId");
        const name = stringField(body, "name");
        const type = stringField(body, "type") as AudioSourceType;
        const ttlMs = body.ttlMs === undefined ? undefined : integerField(body, "ttlMs");
        const token = this.options.registry.issueSourceToken({ channelId, sourceId, name, type }, ttlMs);
        sendJson(response, 201, { apiVersion: 1, ...token });
        return;
      }

      if (url.pathname === `${API_PREFIX}/source-tokens/revoke` && request.method === "POST") {
        const body = await readJson(request);
        const revoked = this.options.registry.revokeSourceToken(stringField(body, "token"));
        sendJson(response, revoked ? 200 : 404, { revoked });
        return;
      }

      const channelSourcesMatch = url.pathname.match(/^\/v1\/channels\/([^/]+)\/sources$/);
      if (channelSourcesMatch && request.method === "GET") {
        const channelId = decodeSegment(channelSourcesMatch[1]!);
        sendJson(response, 200, { apiVersion: 1, channelId, sources: this.options.registry.listSources(channelId) });
        return;
      }

      const sourceMatch = url.pathname.match(/^\/v1\/channels\/([^/]+)\/sources\/([^/]+)$/);
      if (sourceMatch && request.method === "PATCH") {
        const channelId = decodeSegment(sourceMatch[1]!);
        const sourceId = decodeSegment(sourceMatch[2]!);
        const body = await readJson(request);
        const controls = parseSourceOptions(body);
        this.options.registry.setSourceOptions(channelId, sourceId, controls);
        sendJson(response, 200, { channelId, sourceId, ...controls });
        return;
      }
      if (sourceMatch && request.method === "DELETE") {
        const channelId = decodeSegment(sourceMatch[1]!);
        const sourceId = decodeSegment(sourceMatch[2]!);
        const removed = this.options.registry.removeSource(channelId, sourceId);
        sendJson(response, removed ? 200 : 404, { removed });
        return;
      }

      sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      const status = error instanceof SyntaxError ? 400
        : error instanceof RangeError || error instanceof TypeError ? 400
          : /^(Unknown audio channel|Unknown active source|Unknown source)/.test(messageOf(error)) ? 404
            : messageOf(error).includes("already reserved") || messageOf(error).includes("source limit") ? 409
              : 400;
      sendJson(response, status, { error: status === 404 ? "not_found" : "invalid_request", message: messageOf(error) });
    }
  }

  private handleSocket(socket: WebSocket): void {
    const session: SignalSession = {
      socket,
      offerReceived: false,
      sourceAttachStarted: false,
      answerSent: false,
      closing: false,
      authTimer: setTimeout(() => this.closeSession(session, 4401, "Authentication timeout"), AUTH_TIMEOUT_MS),
    };
    this.sessions.add(session);
    socket.on("message", (data, isBinary) => { void this.handleSignalMessage(session, data, isBinary); });
    socket.on("close", () => this.endSession(session));
    socket.on("error", () => this.endSession(session));
  }

  private async handleSignalMessage(session: SignalSession, data: RawData, isBinary: boolean): Promise<void> {
    if (session.closing) return;
    if (isBinary) {
      this.closeSession(session, 1003, "Text signaling messages required");
      return;
    }
    let message: JsonObject;
    try {
      const text = rawDataText(data);
      if (Buffer.byteLength(text, "utf8") > MAX_SDP_BYTES + 1024) throw new RangeError("Signaling message is too large");
      const parsed: unknown = JSON.parse(text);
      if (!isObject(parsed)) throw new TypeError("Signaling message must be a JSON object");
      message = parsed;
    } catch {
      this.closeSession(session, 1007, "Invalid signaling JSON");
      return;
    }

    if (!session.token) {
      if (message.type !== "authenticate" || typeof message.token !== "string") {
        this.closeSession(session, 4401, "Send source token authentication first");
        return;
      }
      const tokenInfo = this.options.registry.inspectSourceToken(message.token);
      if (!tokenInfo) {
        this.closeSession(session, 4401, "Invalid or expired source token");
        return;
      }
      session.token = message.token;
      session.claim = tokenInfo;
      clearTimeout(session.authTimer);
      session.authTimer = setTimeout(() => this.closeSession(session, 4408, "SDP offer timeout"), OFFER_TIMEOUT_MS);
      this.send(session, {
        type: "authenticated",
        apiVersion: 1,
        channelId: tokenInfo.channelId,
        sourceId: tokenInfo.sourceId,
      });
      return;
    }

    if (message.type !== "offer" || session.offerReceived || typeof message.sdp !== "string") {
      this.closeSession(session, 4400, "Expected one SDP offer");
      return;
    }
    if (Buffer.byteLength(message.sdp, "utf8") > MAX_SDP_BYTES) {
      this.closeSession(session, 4400, "SDP offer is too large");
      return;
    }
    const mediaSections = message.sdp.split(/\r?\n/).filter((line) => line.startsWith("m="));
    if (mediaSections.length !== 1 || !mediaSections[0]!.startsWith("m=audio ")) {
      this.closeSession(session, 4400, "Offer must contain exactly one audio media section");
      return;
    }
    if (!/^a=rtpmap:\d+\s+opus\/48000(?:\/\d+)?\s*$/im.test(message.sdp)) {
      this.closeSession(session, 4400, "Offer must negotiate Opus at a 48000 Hz RTP clock rate");
      return;
    }
    session.offerReceived = true;
    clearTimeout(session.authTimer);
    session.authTimer = setTimeout(() => this.closeSession(session, 4408, "Audio source timeout"), SOURCE_TIMEOUT_MS);
    const peer = new RTCPeerConnection(this.rtcConfiguration);
    session.peer = peer;
    peer.ontrack = (event) => {
      if (event.track.kind !== "audio") {
        this.closeSession(session, 4400, "Only audio sources are supported");
        return;
      }
      void this.attachNegotiatedTrack(session, event.track as MediaStreamTrack<"audio">);
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        this.closeSession(session, 1011, "WebRTC connection failed");
      }
    };
    try {
      await peer.setRemoteDescription({ type: "offer", sdp: message.sdp });
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      if (!peer.localDescription) throw new Error("WebRTC did not produce a local answer");
      this.send(session, {
        type: "answer",
        sdp: peer.localDescription.sdp,
        descriptionType: peer.localDescription.type,
      });
      session.answerSent = true;
      if (session.pendingSource) {
        this.send(session, { type: "source-connected", source: session.pendingSource });
        delete session.pendingSource;
      }
    } catch (error) {
      this.send(session, { type: "error", error: "negotiation_failed", message: messageOf(error) });
      this.closeSession(session, 4400, "WebRTC negotiation failed");
    }
  }

  private async attachNegotiatedTrack(session: SignalSession, track: MediaStreamTrack<"audio">): Promise<void> {
    if (session.closing || !session.token || !session.claim || session.sourceAttachStarted) return;
    if (track.kind !== "audio") {
      this.closeSession(session, 4400, "Only audio sources are supported");
      return;
    }
    session.sourceAttachStarted = true;
    try {
      const detachSource = await this.options.registry.attachSource(session.token, track);
      if (session.closing) {
        detachSource();
        return;
      }
      clearTimeout(session.authTimer);
      session.detachSource = detachSource;
      session.sourceTrack = track;
      const onTrackEnded = () => this.closeSession(session, 1000, "Audio source ended");
      session.onTrackEnded = onTrackEnded;
      track.addEventListener("ended", onTrackEnded, { once: true });
      const source = this.options.registry.listSources(session.claim.channelId)
        .find(({ sourceId }) => sourceId === session.claim!.sourceId);
      if (!source) throw new Error("Source attachment completed without registry metadata");
      if (session.answerSent) this.send(session, { type: "source-connected", source });
      else session.pendingSource = source;
    } catch (error) {
      this.send(session, { type: "error", error: "source_rejected", message: messageOf(error) });
      this.closeSession(session, 4403, "Source token rejected");
    }
  }

  private closeSession(session: SignalSession, code: number, reason: string): void {
    if (session.closing) return;
    session.closing = true;
    this.cleanupSession(session);
    if (session.socket.readyState === WebSocket.OPEN || session.socket.readyState === WebSocket.CONNECTING) {
      session.socket.close(code, reason.slice(0, 120));
    }
  }

  private cleanupSession(session: SignalSession): void {
    clearTimeout(session.authTimer);
    this.sessions.delete(session);
    const detachSource = session.detachSource;
    delete session.detachSource;
    detachSource?.();
    if (session.sourceTrack && session.onTrackEnded) {
      session.sourceTrack.removeEventListener("ended", session.onTrackEnded);
    }
    delete session.sourceTrack;
    delete session.onTrackEnded;
    const peer = session.peer;
    delete session.peer;
    if (peer && peer.connectionState !== "closed") void peer.close();
  }

  private endSession(session: SignalSession): void {
    session.closing = true;
    this.cleanupSession(session);
  }

  private send(session: SignalSession, message: JsonObject): void {
    if (session.socket.readyState === WebSocket.OPEN) session.socket.send(JSON.stringify(message));
  }

  private isAdmin(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) return false;
    const candidate = Buffer.from(header.slice(7));
    const expected = Buffer.from(this.options.adminToken);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }

  private isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    return this.allowedOrigins.has(origin);
  }
}

function parseSourceOptions(body: JsonObject): SourceOptions {
  const options: SourceOptions = {};
  if (body.gain !== undefined) {
    if (typeof body.gain !== "number" || !Number.isFinite(body.gain) || body.gain < 0 || body.gain > 2) {
      throw new RangeError("gain must be a finite number between 0 and 2");
    }
    options.gain = body.gain;
  }
  if (body.muted !== undefined) {
    if (typeof body.muted !== "boolean") throw new TypeError("muted must be a boolean");
    options.muted = body.muted;
  }
  if (Object.keys(options).length === 0) throw new TypeError("Provide gain and/or muted");
  return options;
}

async function readJson(request: IncomingMessage): Promise<JsonObject> {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new TypeError("Content-Type must be application/json");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.byteLength;
    if (length > MAX_JSON_BODY_BYTES) throw new RangeError("JSON body is too large");
    chunks.push(buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!isObject(parsed)) throw new TypeError("JSON body must be an object");
  return parsed;
}

function sendJson(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (response.headersSent) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), ...headers });
  response.end(body);
}

function safeUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try { return new URL(value, "http://localhost"); } catch { return undefined; }
}

function decodeSegment(value: string): string {
  try { return decodeURIComponent(value); } catch { throw new TypeError("Malformed URL path segment"); }
}

function stringField(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${key} must be a non-empty string`);
  return value;
}

function integerField(body: JsonObject, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`${key} must be an integer`);
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function rejectUpgrade(socket: import("node:stream").Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
