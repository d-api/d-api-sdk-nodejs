import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { BrowserDeviceAudio } from './browser-audio';
import { LiveCall } from './live-call';
import { FRAME_SAMPLES } from './pcm';
import { BrowserWebRtcMedia } from './webrtc-browser';
import { NodeWebRtcMedia, WebRtcSetupError, type WebRtcMedia } from './webrtc-node';
import type { CallMediaOptions, CallTransportChange } from '../types/calls';

type Listener = (event: any) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
type Msg = Record<string, unknown>;

const WS_URL = 'wss://api.test/voip/stream?callId=C1&token=t';

/** The backend's /voip/stream, answering the WebRTC signalling like production does. */
class Server {
  static sockets: Server[] = [];
  /** What the next sockets answer to `webrtc.config`. */
  static webrtc: Msg = { type: 'webrtc.config', iceServers: [] };
  static get last(): Server {
    return Server.sockets[Server.sockets.length - 1];
  }
  binaryType = 'blob';
  readyState = 0;
  controls: Msg[] = [];
  frames = 0;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    Server.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.fire('open', {});
    });
  }
  addEventListener(type: string, l: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), l]);
  }
  send(data: string | Uint8Array) {
    if (typeof data !== 'string') {
      this.frames++;
      return;
    }
    const msg = JSON.parse(data) as Msg;
    this.controls.push(msg);
    if (msg.type === 'webrtc.config') queueMicrotask(() => this.push(Server.webrtc));
    if (msg.type === 'webrtc.offer') queueMicrotask(() => this.push({ type: 'webrtc.answer', sdp: 'v=0' }));
  }
  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.fire('close', { code, reason });
  }
  fire(type: string, event: unknown) {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
  push(msg: unknown) {
    this.fire('message', { data: JSON.stringify(msg) });
  }
  pushAudio() {
    this.fire('message', { data: new Int16Array(FRAME_SAMPLES).buffer });
  }
  sent(type: string) {
    return this.controls.filter((c) => c.type === type);
  }
}

class FakePeer implements WebRtcMedia {
  closed = 0;
  private drop: ((reason: string) => void) | null = null;
  constructor(private readonly connecting: Promise<void> = Promise.resolve()) {}
  async createOffer() {
    return 'v=0 offer';
  }
  async acceptAnswer() {
    if (this.closed) throw new Error('InvalidStateError');
  }
  waitConnected() {
    return this.connecting;
  }
  onDrop(listener: (reason: string) => void) {
    this.drop = listener;
  }
  write() {}
  close() {
    this.closed++;
  }
  loseConnection(reason: string) {
    this.drop?.(reason);
  }
}

/** The microphone: `closed` is whether the SDK let it go. */
class FakeDevice {
  static opened: FakeDevice[] = [];
  microphone = {} as MediaStream;
  speakerDeviceId = undefined;
  closed = false;
  played = 0;
  constructor(readonly speak: (frame: Int16Array) => void) {
    FakeDevice.opened.push(this);
  }
  play() {
    this.played++;
  }
  setMuted() {}
  close() {
    this.closed = true;
  }
}

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

const realVersions = Object.getOwnPropertyDescriptor(process, 'versions')!;
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function asBrowser() {
  Object.defineProperty(process, 'versions', { value: {}, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: () => undefined } },
    configurable: true,
    writable: true,
  });
}

function asNode() {
  Object.defineProperty(process, 'versions', realVersions);
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
}

/** The peers WebRTC attempts get, in order; the last one repeats. */
function browserPeers(...peers: FakePeer[]) {
  let i = 0;
  return spyOn(BrowserWebRtcMedia, 'create').mockImplementation(
    async () => peers[Math.min(i++, peers.length - 1)] as unknown as BrowserWebRtcMedia
  );
}

function pendingPeer() {
  let connected = () => {};
  const peer = new FakePeer(new Promise<void>((resolve) => (connected = resolve)));
  return { peer, connected: () => connected() };
}

async function connect(options: CallMediaOptions = {}) {
  const call = await LiveCall.connect('C1', WS_URL, { WebSocket: Server, ...options });
  const changes: CallTransportChange[] = [];
  call.on('transport', (t) => changes.push(t));
  return { call, changes };
}

beforeEach(() => {
  Server.sockets = [];
  Server.webrtc = { type: 'webrtc.config', iceServers: [] };
  FakeDevice.opened = [];
  spyOn(BrowserDeviceAudio, 'open').mockImplementation(
    async (onMicFrame) => new FakeDevice(onMicFrame) as unknown as BrowserDeviceAudio
  );
  asBrowser();
});

afterEach(() => {
  asNode();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('default transport', () => {
  it('is WebRTC in the browser', async () => {
    browserPeers(new FakePeer());
    const { call, changes } = await connect();
    await flush();
    expect(call.transport).toBe('webrtc');
    expect(changes).toEqual([{ transport: 'webrtc' }]);
    expect(Server.last.sent('media')).toEqual([{ type: 'media', transport: 'webrtc' }]);
  });

  it('is still the WebSocket on Node', async () => {
    asNode();
    const create = spyOn(NodeWebRtcMedia, 'create');
    const { call, changes } = await connect();
    await flush();
    expect(call.transport).toBe('websocket');
    expect(Server.last.controls).toEqual([]);
    expect(changes).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it('is still the WebSocket in the browser when the page handles the PCM itself', async () => {
    const { call, changes } = await connect({ audio: 'pcm' });
    await flush();
    expect(call.transport).toBe('websocket');
    expect(Server.last.controls).toEqual([]);
    expect(changes).toEqual([]);
  });

  it('gives way to an explicit transport: websocket', async () => {
    const create = browserPeers(new FakePeer());
    const { call } = await connect({ transport: 'websocket' });
    await flush();
    expect(call.transport).toBe('websocket');
    expect(Server.last.controls).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  // The browser hands out no PCM on WebRTC, so a page that already listens to it would go deaf on upgrade.
  it('stays on the WebSocket when the page listens to the audio', async () => {
    const create = browserPeers(new FakePeer());
    Server.webrtc = { type: 'ignored' };
    const { call, changes } = await connect();
    let heard = 0;
    call.on('audio', () => heard++);
    Server.last.push({ type: 'webrtc.config', iceServers: [] });
    await flush();
    Server.last.pushAudio();
    expect(heard).toBe(1);
    expect(create).not.toHaveBeenCalled();
    expect(changes).toEqual([{ transport: 'websocket', reason: 'audio_listener' }]);
  });

  it('stays on the WebSocket when the page starts listening while WebRTC connects', async () => {
    const { peer, connected } = pendingPeer();
    browserPeers(peer);
    const { call, changes } = await connect();
    await flush();
    call.on('audio', () => undefined);
    connected();
    await flush();
    expect(call.transport).toBe('websocket');
    expect(peer.closed).toBe(1);
    expect(changes).toEqual([{ transport: 'websocket', reason: 'audio_listener' }]);
  });

  it('follows an explicit transport: webrtc even when the page listens to the audio', async () => {
    browserPeers(new FakePeer());
    const { call } = await connect({ transport: 'webrtc' });
    call.on('audio', () => undefined);
    await flush();
    expect(call.transport).toBe('webrtc');
  });
});

describe('fallback of the default', () => {
  const FAILURES: Array<[string, () => void]> = [
    ['unavailable', () => (Server.webrtc = { type: 'webrtc.error', code: 'unavailable' })],
    ['ice_timeout', () => void browserPeers(new FakePeer(Promise.reject(new WebRtcSetupError('ice_timeout', 'no route'))))],
    ['unsupported_runtime', () => undefined], // this "browser" has no RTCPeerConnection
  ];

  it.each(FAILURES)('keeps the same call on the WebSocket (%s)', async (reason, fail) => {
    fail();
    const { call, changes } = await connect();
    await flush();
    expect(changes).toEqual([{ transport: 'websocket', reason }]);

    const [mic] = FakeDevice.opened;
    Server.last.push({ type: 'accepted' });
    mic.speak(new Int16Array(FRAME_SAMPLES));
    Server.last.pushAudio();
    expect(Server.last.frames).toBe(1);
    expect(mic.played).toBe(1);
    expect(Server.sockets).toHaveLength(1); // no second call
    expect(FakeDevice.opened).toHaveLength(1); // no second microphone
    call.close();
  });

  // Never asked for WebRTC, so WebRTC must not be what ends the call.
  it('does not fail the call over a fallback: false meant for an explicit webrtc', async () => {
    Server.webrtc = { type: 'webrtc.error', code: 'unavailable' };
    const { call, changes } = await connect({ fallback: false });
    await flush();
    expect(changes).toEqual([{ transport: 'websocket', reason: 'unavailable' }]);
    expect(Server.last.readyState).toBe(1);
    call.close();
  });

  it('moves the microphone back to the same socket when WebRTC drops mid-call', async () => {
    const peer = new FakePeer();
    browserPeers(peer);
    const { call, changes } = await connect();
    await flush();
    Server.last.push({ type: 'accepted' });
    const [mic] = FakeDevice.opened;
    mic.speak(new Int16Array(FRAME_SAMPLES));
    expect(Server.last.frames).toBe(0); // the WebRTC track carries it

    peer.loseConnection('webrtc_disconnected');
    mic.speak(new Int16Array(FRAME_SAMPLES));
    expect(peer.closed).toBe(1);
    expect(Server.last.frames).toBe(1);
    expect(mic.closed).toBe(false);
    expect(Server.last.sent('media').map((m) => m.transport)).toEqual(['webrtc', 'websocket']);
    expect(changes[1]).toEqual({ transport: 'websocket', reason: 'webrtc_disconnected' });
    expect(Server.sockets).toHaveLength(1);
    expect(Server.last.sent('hangup')).toEqual([]);
    call.close();
  });
});

describe('asking for WebRTC in the browser', () => {
  // Bug: it surfaced as a ReferenceError, retried for the whole call.
  it('falls back for good when the browser has no RTCPeerConnection', async () => {
    const { call, changes } = await connect({ transport: 'webrtc' });
    await flush();
    jest.useFakeTimers();
    jest.advanceTimersByTime(60000);
    await flush();
    expect(changes).toEqual([{ transport: 'websocket', reason: 'unsupported_runtime' }]);
    expect(Server.last.sent('webrtc.config')).toHaveLength(1);
    call.close();
  });

  // Bug: both paths drop together on a network change. The `media: websocket`
  // went out on the dying socket, the server resumed the call on WebRTC and the
  // call stayed mute both ways.
  it('tells the server where the audio is after a reconnect', async () => {
    const peer = new FakePeer();
    browserPeers(peer);
    const { call } = await connect({ transport: 'webrtc' });
    await flush();
    jest.useFakeTimers();
    const dying = Server.last;
    dying.readyState = 2;
    peer.loseConnection('webrtc_disconnected');
    dying.close(1006);
    jest.advanceTimersByTime(250);
    await flush();
    expect(Server.sockets).toHaveLength(2);
    expect(Server.last.sent('media')).toEqual([{ type: 'media', transport: 'websocket' }]);
    call.close();
  });
});

describe('nothing left hanging', () => {
  it.each([
    ['the call ends', () => Server.last.push({ type: 'ended' })],
    ['the socket closes for good', () => Server.last.close(1008)],
  ])('releases the microphone and the peer when %s while WebRTC connects', async (_name, end) => {
    const { peer, connected } = pendingPeer();
    browserPeers(peer);
    const { call, changes } = await connect({ transport: 'webrtc' });
    await flush();
    end();
    connected();
    await flush();
    expect(peer.closed).toBeGreaterThan(0);
    expect(FakeDevice.opened[0].closed).toBe(true);
    expect(call.transport).toBe('websocket');
    expect(changes).toEqual([]);
  });

  // Bug: the call ended before the peer was assigned, so nobody closed it.
  it('closes a peer that only becomes ready after the call ended', async () => {
    const peer = new FakePeer();
    let ready: (media: BrowserWebRtcMedia) => void = () => {};
    spyOn(BrowserWebRtcMedia, 'create').mockImplementation(() => new Promise((resolve) => (ready = resolve)));
    const { changes } = await connect({ transport: 'webrtc' });
    await flush();
    Server.last.push({ type: 'ended' });
    ready(peer as unknown as BrowserWebRtcMedia);
    await flush();
    expect(peer.closed).toBe(1);
    expect(Server.last.sent('webrtc.offer')).toEqual([]);
    expect(changes).toEqual([]);
  });

  // Bug: failing the pending signal scheduled a retry after the timers had been
  // stopped, and a dead call kept retrying (and reporting fallbacks) forever.
  it.each([
    ['hung up here', (call: LiveCall) => call.close()],
    ['closed by the server', () => Server.last.close(1008)],
  ])('does not report or retry WebRTC on a call %s', async (_name, end) => {
    const create = browserPeers(new FakePeer());
    Server.webrtc = { type: 'ignored' }; // the signalling never answers
    const { call, changes } = await connect({ transport: 'webrtc' });
    end(call);
    jest.useFakeTimers();
    await flush();
    jest.advanceTimersByTime(120000);
    await flush();
    expect(changes).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(Server.last.sent('webrtc.config')).toHaveLength(1);
    expect(FakeDevice.opened[0].closed).toBe(true);
  });
});

describe('transport report', () => {
  it('says the call went over WebRTC, to the page and to the server', async () => {
    browserPeers(new FakePeer());
    const { call } = await connect();
    await flush();
    const report = { requested: 'webrtc', transport: 'webrtc', webrtcConnected: true, fallbacks: 0 } as const;
    expect(call.transportReport).toEqual(report);
    expect(Server.last.sent('transport.report')).toEqual([{ type: 'transport.report', ...report }]);

    Server.last.push({ type: 'ended' });
    expect(call.transportReport).toEqual(report);
  });

  it('says why the call never left the WebSocket, counting the background retries once', async () => {
    Server.webrtc = { type: 'webrtc.error', code: 'gateway_error' };
    const { call } = await connect();
    await flush();
    jest.useFakeTimers();
    const report = {
      requested: 'webrtc',
      transport: 'websocket',
      webrtcConnected: false,
      fallbacks: 1,
      fallbackReason: 'gateway_error',
    } as const;
    expect(call.transportReport).toEqual(report);
    jest.advanceTimersByTime(30000);
    await flush();
    expect(call.transportReport).toEqual(report);
    expect(Server.last.sent('transport.report')).toEqual([{ type: 'transport.report', ...report }]);
    call.close();
  });

  it('keeps the reason of a drop after WebRTC comes back', async () => {
    const first = new FakePeer();
    browserPeers(first, new FakePeer());
    const { call, changes } = await connect();
    await flush();
    jest.useFakeTimers();
    first.loseConnection('webrtc_failed');
    expect(call.transportReport).toMatchObject({ transport: 'websocket', webrtcConnected: true, fallbacks: 1 });
    jest.advanceTimersByTime(2000);
    await flush();
    expect(changes.map((c) => c.transport)).toEqual(['webrtc', 'websocket', 'webrtc']);
    expect(call.transportReport).toEqual({
      requested: 'webrtc',
      transport: 'webrtc',
      webrtcConnected: true,
      fallbacks: 1,
      fallbackReason: 'webrtc_failed',
    });
    call.close();
  });

  it('reaches the server after a reconnect when the fallback happened on a dying socket', async () => {
    const peer = new FakePeer();
    browserPeers(peer);
    const { call } = await connect();
    await flush();
    jest.useFakeTimers();
    const dying = Server.last;
    dying.readyState = 2;
    peer.loseConnection('webrtc_disconnected');
    dying.close(1006);
    jest.advanceTimersByTime(250);
    await flush();
    expect(Server.last.sent('transport.report')).toMatchObject([{ transport: 'websocket', fallbacks: 1 }]);
    call.close();
  });

  it('sends nothing to the server on Node', async () => {
    asNode();
    spyOn(NodeWebRtcMedia, 'create').mockResolvedValue(new FakePeer() as unknown as NodeWebRtcMedia);
    const { call } = await connect({ transport: 'webrtc' });
    await flush();
    expect(call.transportReport).toMatchObject({ requested: 'webrtc', transport: 'webrtc' });
    expect(Server.last.sent('transport.report')).toEqual([]);
    call.close();
  });
});
