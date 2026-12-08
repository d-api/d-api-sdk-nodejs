# Changelog

## 1.7.0 (2026-12-07)

### Changed

- **Browser: live calls now use WebRTC by default**, with the WebSocket as the automatic
  fallback. To keep the previous behavior: `LiveCall.connect(callId, wsUrl, { transport: 'websocket' })`.
- Nothing changes on Node, with `audio: 'pcm'`, or when you already pass `transport`. A page
  that uses `on('audio')` without choosing a transport also stays on the WebSocket.

### Added

- `call.transportReport`: transport requested and used, number of fallbacks and the reason
  of the last one.

### Fixed

- A call stayed mute when WebRTC and the WebSocket dropped together (a network change) and
  the WebSocket came back first.
- A WebRTC connection could stay open when the call ended while it was being set up.
- WebRTC was retried in the background after the call was over.
- A browser without WebRTC was retried for the whole call instead of falling back once.
