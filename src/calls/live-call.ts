import type {
  CallEvent,
  CallMediaOptions,
  CallMediaPath,
  CallMediaTransport,
  CallRecording,
  CallTransportChange,
  CallTransportReport,
} from '../types/calls';
import { Emitter } from './emitter';
import { FRAME_SAMPLES, FrameAssembler, bytesToSamples, samplesToBytes, toSamples } from './pcm';
import { NodeWebRtcMedia, WebRtcSetupError, isNode, type IceServer, type WebRtcMedia } from './webrtc-node';
import { BrowserWebRtcMedia } from './webrtc-browser';
import { BrowserDeviceAudio } from './browser-audio';
import { resolveWebSocket, type WsCtor, type WsLike } from './ws';

export interface LiveCallEvents {
  /** Lifecycle event (`calling`, `ringing`, `accepted`, `connected`, ...). */
  event: CallEvent;
  /** 20 ms of the contact's audio: 320 samples, s16, 16 kHz, mono. */
  audio: Int16Array;
  /** The audio moved between WebSocket and WebRTC. */
  transport: CallTransportChange;
  /** The call's recording is ready (sent after the call ends). */
  recording: CallRecording;
  /** The call is over (`ended` or `not_answered`). */
  ended: CallEvent;
  error: Error;
  /** The media socket closed for good. */
  close: { code: number; reason: string };
}

// The audio flows on the WebSocket while WebRTC sets up, so waiting longer costs
// nothing; giving up too early left high-latency sellers (mobile, congested
// office links) on the worse path for the whole call (backend#469).
const SIGNAL_TIMEOUT_MS = 15000;
// Back on WebRTC after a fallback: first retry soon, then back off.
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;
// Reasons that won't change during the call: retrying would only repeat them.
const PERMANENT_FAILURES = new Set([
  'unavailable',
  'missing_dependency',
  'unsupported_runtime',
  'invalid_offer',
  'audio_listener',
]);
// Under the server's 20 s grace for a dropped socket.
const RECONNECT_BUDGET_MS = 18000;
const RECONNECT_MAX_DELAY_MS = 2000;
// Normal close, policy violation (auth): the server will not take the call back.
const FINAL_CLOSE_CODES = new Set([1000, 1008]);
// How long to wait for the server before giving up on hanging up an abandoned call.
const ABANDON_TIMEOUT_MS = 5000;
// Cumulative, so the server keeps only the latest; the last one before hangup is at most this old.
const STATS_INTERVAL_MS = 5000;
// The worker answers with its TURN relay already allocated: 2 s cover the checks and DTLS (D-155 §3.3).
const DIRECT_CONNECT_TIMEOUT_MS = 2000;

type SignalType = 'webrtc.config' | 'webrtc.answer';
interface Pending {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isBrowser(): boolean {
  return !isNode() && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
}

/** In the browser WebRTC only carries the device's audio, not PCM; on Node it needs an extra package. */
function defaultTransport(audio: 'device' | 'pcm'): CallMediaTransport {
  return audio === 'device' && isBrowser() ? 'webrtc' : 'websocket';
}

function withQuery(url: string, key: string, value: string): string {
  const u = new URL(url);
  u.searchParams.set(key, value);
  return u.toString();
}

/**
 * Hang up a call we can't take, best-effort and bounded: never throws. Without
 * `resume`, so the server ends it on close. It waits for the first event: the
 * server ignores frames until it has authorized the socket.
 */
function abandonCall(wsUrl: string, WebSocketImpl: WsCtor): Promise<void> {
  return new Promise((resolve) => {
    let ws: WsLike;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      try {
        ws?.close(1000, 'client_abandon');
      } catch {
        // already closed
      }
      resolve();
    };
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch {
      resolve();
      return;
    }
    timer = setTimeout(finish, ABANDON_TIMEOUT_MS);
    ws.addEventListener('message', (event: { data: unknown }) => {
      if (typeof event.data !== 'string') return;
      try {
        ws.send(JSON.stringify({ type: 'hangup' }));
      } finally {
        finish();
      }
    });
    ws.addEventListener('error', finish);
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * A WhatsApp call's real-time audio. The WebSocket always carries the control
 * (events, mute, hangup). The audio rides it too, unless `transport: 'webrtc'`
 * (the browser's default) moves it to a WebRTC peer, with the WebSocket as the
 * fallback. On Node the API is the same either way: `on('audio')` to listen,
 * `sendAudio()` to speak.
 */
export class LiveCall extends Emitter<LiveCallEvents> {
  private ws: WsLike | null = null;
  private media: CallMediaTransport = 'websocket';
  private rtc: WebRtcMedia | null = null;
  private device: BrowserDeviceAudio | null = null;
  /** The other side answered; device audio holds the mic until then. */
  private answered = false;
  private retryDelay = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  /** The caller was already told the call is on the WebSocket and why. */
  private fallbackReported = false;
  private fallbacks = 0;
  private fallbackReason: string | undefined;
  private readonly uplink: FrameAssembler;
  private readonly pending = new Map<SignalType, Pending>();
  private ended = false;
  /** Over for this side (ended, closed here or socket gone): no new peer, retry or report past it. */
  private finished = false;
  /** The server was told at least once that the audio is on WebRTC. */
  private webrtcConnected = false;
  /** Route of the last WebRTC connection; only reported with `directMedia`. */
  private path: CallMediaPath | undefined;
  /** The direct route failed once: this call never offers it again (D-155 §3.3). */
  private directFailed = false;
  private muted = false;
  private closedByUs = false;
  private droppedAt: number | null = null;
  /** The caller did not choose a transport. */
  private readonly transportByDefault: boolean;
  private readonly opts: Required<
    Pick<
      CallMediaOptions,
      'transport' | 'fallback' | 'webrtcConnectTimeoutMs' | 'resume' | 'audio' | 'directMedia' | 'directConnectTimeoutMs'
    >
  >;

  private constructor(
    readonly callId: string,
    private readonly url: string,
    private readonly WebSocketImpl: WsCtor,
    options: CallMediaOptions
  ) {
    super();
    const audio = options.audio ?? (isBrowser() ? 'device' : 'pcm');
    this.transportByDefault = options.transport === undefined;
    this.opts = {
      transport: options.transport ?? defaultTransport(audio),
      // Who did not ask for WebRTC must not lose the call over it.
      fallback: this.transportByDefault || (options.fallback ?? true),
      webrtcConnectTimeoutMs: options.webrtcConnectTimeoutMs ?? 20000,
      resume: options.resume ?? true,
      audio,
      directMedia: options.directMedia ?? false,
      directConnectTimeoutMs: options.directConnectTimeoutMs ?? DIRECT_CONNECT_TIMEOUT_MS,
    };
    this.uplink = new FrameAssembler((frame) => this.sendFrame(frame));
  }

  /** Open the media socket of a call placed with `calls.stream()` / `calls.accept()`. */
  static async connect(callId: string, wsUrl: string, options: CallMediaOptions = {}): Promise<LiveCall> {
    const WebSocketImpl = await resolveWebSocket(options.WebSocket);
    const url = options.resume === false ? wsUrl : withQuery(wsUrl, 'resume', '1');
    const call = new LiveCall(callId, url, WebSocketImpl, options);
    if (call.opts.audio === 'device') {
      // Asks for the microphone before dialling the media: a refusal fails here, not mid-call.
      try {
        call.device = await BrowserDeviceAudio.open((frame) => call.onMicFrame(frame), {
          microphoneDeviceId: options.microphoneDeviceId,
          speakerDeviceId: options.speakerDeviceId,
          workletUrl: options.workletUrl,
        });
      } catch (err) {
        // The call is already ringing on the other side; without this it rings on with nobody here.
        await abandonCall(wsUrl, WebSocketImpl);
        throw err;
      }
    }
    try {
      await call.open();
    } catch (err) {
      call.closeDevice();
      throw err;
    }
    if (call.opts.transport === 'webrtc') void call.upgradeToWebRtc();
    return call;
  }

  /** Where the audio is flowing right now. */
  get transport(): CallMediaTransport {
    return this.media;
  }

  /** How the audio travelled so far. Still there after the call ends. */
  get transportReport(): CallTransportReport {
    return {
      requested: this.opts.transport,
      transport: this.media,
      webrtcConnected: this.webrtcConnected,
      fallbacks: this.fallbacks,
      ...(this.fallbackReason && { fallbackReason: this.fallbackReason }),
      ...(this.opts.directMedia && this.path && { path: this.path }),
    };
  }

  /**
   * Send your audio: s16 PCM, 16 kHz, mono, as samples or raw little-endian
   * bytes, in chunks of any size. Feed it at real-time pace.
   *
   * Audio sent before the other side answers (`accepted`) is dropped: the call
   * buffers it and it would play late for the rest of the call.
   */
  sendAudio(audio: Int16Array | ArrayBuffer | ArrayBufferView): void {
    if (this.ended || !this.answered) return;
    this.uplink.push(toSamples(audio));
  }

  /**
   * Stop (or resume) sending your audio. It is also enforced here, not only by
   * the server: live phone calls mute on the client side.
   */
  mute(muted: boolean): void {
    this.muted = muted;
    this.device?.setMuted(muted);
    this.sendControl({ type: 'mute', muted });
  }

  /** End the call. `ended` and `close` follow. */
  hangup(): void {
    this.sendControl({ type: 'hangup' });
  }

  /** Close the media (ends the call too). */
  close(): void {
    this.closedByUs = true;
    this.finish();
    this.ws?.close(1000, 'client_close');
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.url);
      ws.binaryType = 'arraybuffer';
      let opened = false;
      ws.addEventListener('open', () => {
        opened = true;
        this.ws = ws;
        this.droppedAt = null;
        // Either way: the server resumes the call on the transport it last heard
        // of, and a fallback told only to the dying socket would leave it mute.
        if (this.webrtcConnected) {
          this.sendControl({ type: 'media', transport: this.wireTransport() });
          this.sendTransportReport();
        }
        resolve();
      });
      ws.addEventListener('message', (event: { data: unknown }) => this.onMessage(event.data));
      ws.addEventListener('error', () => {
        if (!opened) reject(new Error('Could not open the call media socket'));
      });
      ws.addEventListener('close', (event: { code: number; reason: string }) => {
        if (!opened) return;
        void this.onClose(ws, event.code, event.reason);
      });
    });
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'string') {
      if (this.media !== 'websocket') return;
      const frame = bytesToSamples(data as ArrayBuffer);
      this.device?.play(frame);
      this.emit('audio', frame);
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(msg.type ?? '');
    switch (type) {
      case 'webrtc.config':
      case 'webrtc.answer':
        this.settle(type, msg);
        return;
      case 'webrtc.error':
        this.failPending(new WebRtcSetupError(String(msg.code ?? 'webrtc_error'), `WebRTC refused: ${String(msg.code)}`));
        return;
      case 'recording':
        this.emit('recording', { url: String(msg.url ?? ''), files: msg.files as Record<string, string> | undefined });
        return;
      case 'error':
        this.emit('error', new Error(`${String(msg.code ?? 'error')}: ${String(msg.msg ?? '')}`));
        return;
    }
    const event = msg as CallEvent;
    if (type === 'accepted' || type === 'connected') this.answered = true;
    this.emit('event', event);
    if (type === 'ended' || type === 'not_answered') {
      this.ended = true;
      this.finish();
      this.emit('ended', event);
    }
  }

  private async onClose(ws: WsLike, code: number, reason: string): Promise<void> {
    if (this.ws !== ws) return;
    this.ws = null;
    const resumable = this.opts.resume && !this.ended && !this.closedByUs && !FINAL_CLOSE_CODES.has(code);
    if (resumable && (await this.reconnect())) return;
    this.finish();
    this.emit('close', { code, reason });
  }

  /** The server parks a dropped call for ~20 s; retry within that window. */
  private async reconnect(): Promise<boolean> {
    this.droppedAt ??= Date.now();
    for (let attempt = 0; Date.now() - this.droppedAt < RECONNECT_BUDGET_MS; attempt++) {
      await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** attempt, RECONNECT_MAX_DELAY_MS)));
      if (this.closedByUs) return false;
      try {
        await this.open();
        return true;
      } catch {
        // keep trying until the budget runs out
      }
    }
    return false;
  }

  private async upgradeToWebRtc(): Promise<void> {
    try {
      let config = await this.signal('webrtc.config', this.configRequest());
      if (this.offersDirect(config)) {
        if ((await this.tryDirect(config)) || this.finished) return;
        // Straight to the gateway, no backoff: the audio is on the WebSocket meanwhile.
        config = await this.signal('webrtc.config', this.configRequest());
      }
      await this.connectPeer(config, 'gateway', this.opts.webrtcConnectTimeoutMs);
    } catch (err) {
      this.fallBack(err instanceof WebRtcSetupError ? err.reason : 'webrtc_error', err as Error);
    }
  }

  /** Without `directMedia` it is the 1.7.0 request, byte for byte. */
  private configRequest(): Record<string, unknown> {
    if (!this.opts.directMedia) return { type: 'webrtc.config' };
    return { type: 'webrtc.config', paths: this.directFailed ? ['gateway'] : ['direct', 'gateway'] };
  }

  /** Only what was asked for: a direct answer to a call that did not offer it is ignored. */
  private offersDirect(config: Record<string, unknown>): boolean {
    return config.path === 'direct' && this.opts.directMedia && !this.directFailed;
  }

  /** Any failure of the direct route sends the call to the gateway, for good. */
  private async tryDirect(config: Record<string, unknown>): Promise<boolean> {
    try {
      await this.connectPeer(config, 'direct', this.opts.directConnectTimeoutMs);
      return true;
    } catch (err) {
      // Not the route's fault: the gateway would refuse it the same way.
      if (err instanceof WebRtcSetupError && err.reason === 'audio_listener') throw err;
      this.directFailed = true;
      this.teardownRtc();
      return false;
    }
  }

  private async connectPeer(config: Record<string, unknown>, path: CallMediaPath, timeoutMs: number): Promise<void> {
    this.assertNobodyNeedsPcm();
    const rtc = await this.createPeer((config.iceServers as IceServer[]) ?? []);
    if (this.finished) {
      rtc.close();
      return;
    }
    this.rtc = rtc;
    const answer = await this.signal('webrtc.answer', this.offerRequest(path, await rtc.createOffer()));
    await rtc.acceptAnswer(String(answer.sdp));
    await rtc.waitConnected(timeoutMs);
    if (this.finished || this.rtc !== rtc) return;
    this.assertNobodyNeedsPcm();

    rtc.onDrop((why) => this.onPeerDrop(path, why));
    this.retryDelay = RETRY_MIN_MS;
    this.fallbackReported = false;
    this.media = 'webrtc';
    this.path = path;
    this.webrtcConnected = true;
    this.sendControl({ type: 'media', transport: this.wireTransport() });
    this.startStats(rtc);
    this.announceTransport({ transport: 'webrtc' });
  }

  private createPeer(iceServers: IceServer[]): Promise<WebRtcMedia> {
    if (this.device) return BrowserWebRtcMedia.create(iceServers, this.device.microphone, this.device.speakerDeviceId);
    return NodeWebRtcMedia.create(iceServers, (frame) => {
      if (this.media === 'webrtc') this.emit('audio', frame);
    });
  }

  /** No `path` on the gateway's offer: the 1.7.0 message. */
  private offerRequest(path: CallMediaPath, sdp: string): Record<string, unknown> {
    if (path === 'direct') return { type: 'webrtc.offer', path, sdp };
    return { type: 'webrtc.offer', sdp };
  }

  /** What the server is told carries the audio: `direct` only ever for a direct connection. */
  private wireTransport(): string {
    return this.media === 'webrtc' && this.path === 'direct' ? 'direct' : this.media;
  }

  private onPeerDrop(path: CallMediaPath, reason: string): void {
    if (path === 'gateway') {
      this.fallBack(reason);
      return;
    }
    this.directFailed = true;
    this.fallBack(reason);
    if (this.finished) return;
    // The direct peer dropped: on to the gateway now, not after the retry backoff.
    this.stopRetry();
    void this.upgradeToWebRtc();
  }

  /** Browsers hand out no PCM on WebRTC: a page that relied on it before WebRTC became the default keeps it. */
  private assertNobodyNeedsPcm(): void {
    if (!this.transportByDefault || !this.hasListeners('audio')) return;
    throw new WebRtcSetupError('audio_listener', "on('audio') needs the WebSocket in the browser");
  }

  private fallBack(reason: string, cause?: Error): void {
    if (this.finished) return;
    const wasOnWebRtc = this.media === 'webrtc';
    this.teardownRtc();
    this.media = 'websocket';
    if (wasOnWebRtc) this.sendControl({ type: 'media', transport: 'websocket' });
    // A failed retry while already on the WebSocket changes nothing for the caller.
    if (wasOnWebRtc || !this.fallbackReported) {
      this.fallbackReported = true;
      this.fallbacks++;
      this.fallbackReason = reason;
      this.announceTransport({ transport: 'websocket', reason });
    }
    if (!this.opts.fallback) {
      this.emit('error', cause ?? new Error(`WebRTC unavailable: ${reason}`));
      this.close();
      return;
    }
    if (!PERMANENT_FAILURES.has(reason)) this.scheduleRetry();
  }

  private announceTransport(change: CallTransportChange): void {
    this.sendTransportReport();
    this.emit('transport', change);
  }

  /** Browser only. Cumulative, so the server keeps the latest. */
  private sendTransportReport(): void {
    if (this.device) this.sendControl({ type: 'transport.report', ...this.transportReport });
  }

  /** Try WebRTC again in the background; the call keeps flowing on the WebSocket meanwhile. */
  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.finished || this.media === 'webrtc') return;
      void this.upgradeToWebRtc();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
  }

  /** Device mode: the mic goes out only once the other side answered (as in the doc's flow). */
  private onMicFrame(frame: Int16Array): void {
    if (this.answered && !this.ended) this.sendFrame(frame);
  }

  /** Let go of the microphone, the peer and whatever was still waiting. */
  private finish(): void {
    this.finished = true;
    this.stopRetry();
    this.teardownRtc();
    this.closeDevice();
    this.failPending(new Error('call finished'));
  }

  private closeDevice(): void {
    this.device?.close();
    this.device = null;
  }

  private stopRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private startStats(rtc: WebRtcMedia): void {
    clearInterval(this.statsTimer);
    if (!rtc.stats) return;
    this.statsTimer = setInterval(() => void this.reportStats(rtc), STATS_INTERVAL_MS);
  }

  private async reportStats(rtc: WebRtcMedia): Promise<void> {
    const stats = await rtc.stats?.().catch(() => null);
    if (!stats || this.rtc !== rtc || this.media !== 'webrtc') return;
    if (!this.opts.directMedia) {
      this.sendControl({ type: 'webrtc.stats', stats });
      return;
    }
    this.sendControl({ type: 'webrtc.stats', stats, path: this.path });
  }

  private teardownRtc(): void {
    clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    this.rtc?.close();
    this.rtc = null;
  }

  private signal(type: SignalType, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(type);
        reject(new WebRtcSetupError('signal_timeout', `no ${type} from the server`));
      }, SIGNAL_TIMEOUT_MS);
      this.pending.set(type, { resolve, reject, timer });
      this.sendControl(request);
    });
  }

  private settle(type: SignalType, msg: Record<string, unknown>): void {
    const p = this.pending.get(type);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(type);
    p.resolve(msg);
  }

  private failPending(err: Error): void {
    for (const [type, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(type);
      p.reject(err);
    }
  }

  private sendFrame(frame: Int16Array): void {
    if (this.muted) return;
    if (this.media === 'webrtc' && this.rtc) {
      this.rtc.write(frame);
      return;
    }
    if (this.ws?.readyState === 1 && frame.length === FRAME_SAMPLES) this.ws.send(samplesToBytes(frame));
  }

  private sendControl(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }
}
