# Report C — Communication Architecture

## Current Communication Pipeline (Actual Code)

```text
Camera / Microphone
        |
        v
Media Capture (getUserMedia in setupWebRTC)
        |
        v
Local MediaStream → RTCPeerConnection
        |
        v
ICE Candidate Gathering → Cloudflare TURN (iceServers from /api/turn-credentials/)
        |
        v
WebSocket Signaling (ws://liveatlas-cp.onrender.com/ws/tours/{room_id}/)
        |                          |
        |                          v
        |                    TourConsumer.group_send()
        |                          |
        v                          v
   JSON messages (offer/answer/ICE)          Room group broadcasting
        |
        v
Remote RTCPeerConnection
        |
        v
Remote MediaStream → Video element → HTML playback
        |
        v
Video display (remoteVideoRef.srcObject)
```

## Signalling Flow (Actual Implementation)

### 1. WebSocket Connection
- **Component**: `VideoRoom.jsx` useEffect (line 1017-1090)
- **Endpoint**: `new WebSocket(`${protocol}://liveatlas-cp.onrender.com/ws/tours/${normalizedRoomID}/`)`
- **Protocol**: `wss:` for HTTPS, `ws:` for HTTP
- **Normalization**: `roomID.replace("_", "-")` (line 1018)
- **Duplicate prevention**: Checks `ws.current` readyState before creating new socket (line 1027-1034)
- **Reconnect**: On `socket.onclose`, waits `RECONNECT_DELAY_MS` (800ms) then calls `connectWebSocket()` (line 1067-1072)
- **Visibility handler**: On tab hide/show, attempts reconnection if socket gone (line 1094-1105)

### 2. Signal Message Handling
- **Handler**: `socket.onmessage` → `handleSignalMessage(data)` (line 1085)
- **Not shown in current code**: The `handleSignalMessage` function is referenced but its implementation is outside the portion read. Must be inspected.
- **Message types expected**: Based on usage, likely `{type: "offer", ...}`, `{type: "answer", ...}`, `{type: "ice-candidate", ...}`, `{type: "video_format", ...}`

### 3. WebRTC Peer Connection
- **Created in**: `setupWebRTC()` (line 1321)
- **ICE servers**: Fetched from `https://liveatlas-cp.onrender.com/api/turn-credentials/` (line 1455-1465)
- **Configuration**: 
  - `iceCandidatePoolSize: 10`
  - `bundlePolicy: "max-bundle"`
  - `rtcpMuxPolicy: "require"`
  - `encodedInsertableStreams: false`
- **ICE candidate handling**: Inspected in `oniceconnectionstatechange` (line 1485-1658)
  - Logs selected candidate pair (P2P or TURN relay)
  - Single ICE restart on "failed" state (lines 1607-1647)
  - No ICE restart on quality degradation only on failure

### 4. Local Track Addition
- **In**: `setupWebRTC()` (line 1661-1674)
- **Code**: 
  ```javascript
  streamForWebRTC.getTracks().forEach((track) => {
    if (track.kind === "video" && !track.contentHint)
      track.contentHint = "detail";
    if (track.kind === "audio") track.contentHint = "speech";
    const existingSender = peerConnection.current
      .getSenders().find((s) => s.track?.kind === track.kind);
    if (!existingSender) {
      peerConnection.current.addTrack(track, streamForWebRTC);
    }
  });
  ```
- **Content hints**: Video → "detail", Audio → "speech"
- **Key issue**: `addTrack()` is called once during setup. If tracks are later replaced (360° activation), the original sender may not be properly cleaned up.

### 5. Remote Track Reception
- **In**: `peerConnection.current.ontrack` (line 1847+)
- **Code**: `remoteVideoRef.current.srcObject = event.streams[0];`
- **Also**: `detectVideoFormat()` (line 215-239) detects if remote video is 360° (2:1 aspect ratio) or normal

### 6. Video Format Declaration
- **Sent via WebSocket** when format changes:
  - `ws.current.send(JSON.stringify({ type: "video_format", format: "360" }))` or `"normal"`
  - Sent in `handleUse360Video()` (line 463-475)
  - Sent in `handleReturnToCamera()` (line 601-613)
  - Sent in `setupWebRTC()` initial declaration (line 1398-1407)

## WebRTC Communication Flow Diagram (Actual)

```text
Camera/Microphone
        |
        v
getUserMedia stream
        |
        v
├──► RTCPeerConnection (with TURN ICE servers)
        |    |
        |    ├──► addTrack() — video track added once at startup
        |    ├──► addTrack() — audio track added once at startup
        |    ├──► ICE candidate gathering (Cloudflare TURN)
        |    └──► oniceconnectionstatechange — state logging only
        |
        v
   Local MediaStream
        |
        v
   WebSocket Signaling
        |  (offer/answer/ICE candidates via TourConsumer)
        |
        v
   Remote RTCPeerConnection
        |    |
        |    ├──► ontrack → remoteVideoRef.srcObject = event.streams[0]
        |    ├──► ICE candidate pair selection (P2P vs TURN relay)
        |    └──► Browser native congestion control
        |
        v
   Remote MediaStream → Video element
        |
        v
   HTML Video → SpatialRenderer or regular display
```

## Key Architectural Observations

### 1. Signaling vs Data Separation
- The `TourConsumer` broadcasts **all** received JSON messages to the room group
- This means video_format, ICE candidates, SDP offers/answers, and application data all share the same channel
- No separation of concerns in the signaling layer

### 2. One-Way Track Addition
- Tracks are added via `addTrack()` once during `setupWebRTC()`
- No mechanism to remove or replace tracks without `replaceTrack()` (used in 360° switching)
- If 360° track is replaced, the original camera track is supposed to be stopped (lines 456-458 in VideoRoom.jsx), but there may be cleanup issues

### 3. Browser Native Congestion Control is Unopposed
- `EncoderController.applyStartupPreference()` is called once, then **never again**
- `AdaptiveController` produces recommendations but `NetworkEngine.tick()` **never calls** `encoderController.applyProfile()`
- `BrowserController` reports "ENCODER_STUCK_LOW" but VideoRoom only logs, never acts
- **Result**: Browser's native WebRTC congestion control takes over entirely after startup
- When network conditions change (e.g., mobile moves to weaker signal), browser may drastically reduce bitrate
- The system observes this degradation but has **no intervention mechanism**

### 4. ICE Candidate Management
- `iceCandidatePoolSize: 10` — larger pool, may help stability
- ICE restart only on `iceConnectionState === "failed"` (not on quality degradation)
- No ICE restart when network conditions change but connection remains "connected"
- This means if the network path degrades (e.g., relay becomes congested), there's no path recovery mechanism

### 5. TURN Dependency
- TURN credentials fetched once at session start from `/api/turn-credentials/`
- TTL: 86400 seconds (24 hours) per Cloudflare API
- No refresh mechanism during long sessions
- If TURN allocation expires mid-session, connection may degrade without recovery

### 6. No Session Persistence Across Tabs
- WebSocket recreated on reconnect (line 1067-1072)
- Peer connection recreated on reconnect (implicitly via new room join)
- No session state sync between reconnections

## Communication Architecture Summary

The communication pipeline is functionally complete for initial session establishment, but **lacks adaptive quality management** after startup:

1. **Startup**: HD preference applied via `EncoderController.applyStartupPreference()`
2. **During session**: Browser native WebRTC congestion control manages bitrate
3. **Quality degradation**: Observed by `AdaptiveController` and `BrowserController` but **not acted upon**
4. **No re-application** of encoder parameters as network conditions change
5. **No ICE restart** on quality degradation, only on connection failure
6. **Single TURN allocation** per session with no refresh

This design explains the reported behavior: "Initially communicates reasonably well, but after a certain period its latency and video quality deteriorate again." The initial HD setup works, but as network conditions change (especially on mobile), browser congestion control reduces bitrate. The adaptive controllers detect this but cannot intervene because their recommendations are never applied to the encoder.