// WhatsApp live calls (stream mode): the call's audio flows in real time
// between your code and the WhatsApp contact.

export type CallMediaTransport = 'websocket' | 'webrtc';

/** Which WebRTC route carries the audio: straight to the media worker (`direct`) or the WebRTC gateway. */
export type CallMediaPath = 'direct' | 'gateway';

export interface StreamCallOptions {
  sessionId: string;
  /** Destination number (DDI + DDD + number). */
  phone?: string;
  /** Alternative to `phone`: a WhatsApp identifier (JID/LID). */
  identifier?: string;
}

export interface AcceptCallOptions {
  sessionId: string;
  /** callId from the incoming call event. */
  callId: string;
  from?: string;
}

/** Handle to a call's media socket, returned by `calls.stream()` / `calls.accept()`. */
export interface StreamCallResponse {
  success: boolean;
  sessionId: string;
  callId: string;
  wsUrl: string;
  token: string;
  data?: unknown;
}

export interface CallMediaOptions {
  /**
   * Where the audio flows. `webrtc` moves only the audio to WebRTC (UDP, Opus
   * with FEC) and keeps the WebSocket for control; on Node it needs the optional
   * `@roamhq/wrtc` package. If WebRTC can't be set up, the call stays on the
   * WebSocket (see `fallback`).
   *
   * Default: `webrtc` in the browser with `audio: 'device'`; `websocket` on Node
   * and with `audio: 'pcm'`. A page listening to `on('audio')` also stays on the
   * `websocket`, unless it asks for `webrtc`: browsers give no PCM on WebRTC.
   */
  transport?: CallMediaTransport;
  /**
   * Stay on the WebSocket when WebRTC fails instead of failing the call. Default
   * true; `false` only counts with an explicit `transport: 'webrtc'`.
   */
  fallback?: boolean;
  /** How long WebRTC may take to connect before falling back. Default 20000 ms. */
  webrtcConnectTimeoutMs?: number;
  /**
   * Experimental: offer the server the direct media route (browser ⇄ TURN ⇄
   * media worker) before the WebRTC gateway. The server only takes it for
   * sessions it enabled; otherwise the call follows the gateway as without this
   * option. If the direct route fails, the call moves to the gateway at once and
   * never tries the direct route again. Default false.
   */
  directMedia?: boolean;
  /** With `directMedia`: how long the direct route may take to connect before moving to the gateway. Default 2000 ms. */
  directConnectTimeoutMs?: number;
  /** Reconnect-friendly socket: a dropped socket parks the call for a few seconds. Default true. */
  resume?: boolean;
  /** WebSocket implementation for runtimes without a global one (Node < 22): pass `ws`. */
  WebSocket?: unknown;
  /**
   * `device`: the SDK uses the microphone and the speaker itself (browser only).
   * `pcm`: you get the audio with `on('audio')` and send yours with `sendAudio()`.
   * Default: `device` in the browser, `pcm` on Node.
   */
  audio?: 'device' | 'pcm';
  /** Browser, `audio: 'device'`: microphone to use (a `deviceId` from `enumerateDevices`). Default: the system's. */
  microphoneDeviceId?: string;
  /** Browser, `audio: 'device'`: speaker to use (a `deviceId`, where the browser supports `setSinkId`). Default: the system's. */
  speakerDeviceId?: string;
  /**
   * Browser, `audio: 'device'`: URL of the audio worklet module. By default the
   * SDK loads its own from a `blob:` URL, which a strict CSP (e.g. Chrome
   * extensions) refuses; host the worklet and point here instead.
   */
  workletUrl?: string;
}

/** Lifecycle event of the call, as sent by D-API (`calling`, `ringing`, `accepted`, `ended`, ...). */
export interface CallEvent {
  type: string;
  reason?: string;
  [key: string]: unknown;
}

export interface CallTransportChange {
  transport: CallMediaTransport;
  /** Why the call is on this transport (set when WebRTC was not used or dropped). */
  reason?: string;
}

/** How the call's audio travelled so far: read it when the call ends to measure adoption and fallbacks. */
export interface CallTransportReport {
  /** What the call set out to use: the `transport` option or its default. */
  requested: CallMediaTransport;
  /** Where the audio is, or was when the call ended. */
  transport: CallMediaTransport;
  /** The audio went over WebRTC at some point. */
  webrtcConnected: boolean;
  /** Times WebRTC could not be used or dropped, leaving the audio on the WebSocket. */
  fallbacks: number;
  /** Why, the last time: the same values as the `transport` event's `reason`. */
  fallbackReason?: string;
  /** With `directMedia`: the WebRTC route of the last connection (`direct` or `gateway`). */
  path?: CallMediaPath;
}

export interface CallRecording {
  url: string;
  files?: Record<string, string>;
}

export interface RejectCallOptions {
  sessionId: string;
  callId: string;
  /** Caller number, from the incoming call event. */
  from: string;
}

export interface ListenCallsOptions {
  /** Connections to watch for incoming calls (up to 20 per listener). */
  sessionIds: string[];
  /** WebSocket implementation for runtimes without a global one (Node < 22): pass `ws`. */
  WebSocket?: unknown;
}

/** An incoming call event as D-API delivers it. */
export interface IncomingCallEvent {
  type: 'call.offer' | 'call.accepted' | 'call.ended' | 'call.rejected';
  sessionId: string;
  callId: string;
  /** Caller number (resolved from LID when needed). */
  from?: string;
  callCreator?: string;
  timestamp: number;
}
