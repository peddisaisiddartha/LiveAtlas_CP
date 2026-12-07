# Report E — Prior Implementation Risks

## Critical Risks (Immediate Action Required)

### Risk 1: Adaptive Controller Recommendations Never Applied
- **File**: `network/adaptiveController.js`, `network/networkEngine.js`
- **Severity**: CRITICAL
- **Evidence**: 
  - `AdaptiveController.createDecision()` returns `recommendation: { encoderAction: "NO_PARAMETER_CHANGE", applyProfile: false }`
  - `NetworkEngine.tick()` computes `adaptiveDecision` but **never calls `encoderController.applyProfile()`**
  - The entire adaptive network subsystem is diagnostic-only — it measures and reports quality but cannot influence encoder parameters
- **Impact**: Network degradation observed but never remediated — quality can only worsen, never adapt
- **Risk level**: System has no mechanism to improve quality after initial startup

### Risk 2: No Post-Startup Encoder Parameter Management
- **File**: `network/encoderController.js`, `network/networkEngine.js`
- **Severity**: CRITICAL
- **Evidence**:
  - `EncoderController.applyStartupPreference()` called once in `NetworkEngine.start()` (line 57-62)
  - `EncoderController.applyProfile()` method fully implemented but **never invoked after startup**
  - No interval, timer, or event handler re-applies encoder parameters based on changing conditions
- **Impact**: After startup, encoder parameters are fixed at HD settings regardless of network conditions. Browser congestion control takes over unopposed, often reducing bitrate dramatically.
- **Risk level**: No adaptation possible after session start

### Risk 3: Browser ICE Congestion Control Unopposed
- **File**: `VideoRoom.jsx` (ICE stats handler, line 1485+), `network/connectionGuardian.js`
- **Severity**: HIGH
- **Evidence**:
  - Browser's native ICE congestion control manages bitrate and codec selection
  - No application-level cooperation or override
  - When browser detects congestion, it may reduce bitrate, switch codec, or change candidate pairs
  - LiveAtlas has no mechanism to work with or counter browser decisions
- **Impact**: Browser makes independent quality decisions that may conflict with LiveAtlas quality goals
- **Risk level**: Loss of quality control to browser native algorithms

### Risk 4: ICE Restart Only on Connection Failure
- **File**: `VideoRoom.jsx` (line 1607-1647)
- **Severity**: HIGH
- **Evidence**:
  - ICE restart triggered only when `iceConnectionState === "failed"`
  - No ICE restart on quality degradation, RTT increase, or bitrate collapse
  - Code has single-restart guard: `if (iceRestartTimerRef.current) return;`
- **Impact**: If network path degrades (e.g., TURN relay congested, WiFi signal weakens), connection stays on degraded path with no recovery short of complete failure
- **Risk level**: No path recovery for transient network issues

### Risk 5: TURN Allocation Not Refreshed Mid-Session
- **File**: `backend/tours/views.py` (`get_turn_credentials`), `networkEngine.js`
- **Severity**: HIGH
- **Evidence**:
  - TTL: 86400 seconds (24 hours) per Cloudflare API
  - Credentials fetched once at session start
  - No mechanism to refresh TURN credentials during long sessions
  - If allocation expires mid-session, connection may fail or degrade
- **Impact**: Long-duration sessions (>24 hours) will experience TURN expiration, but even sessions <24 hours may suffer if initial allocation fails
- **Risk level**: No mid-session TURN renewal

### Risk 6: Duplicate Event Listeners on Reconnect
- **File**: `network/networkEngine.js` (`registerConnectionListeners`), `VideoRoom.jsx` cleanup (line 1107-1140)
- **Severity**: MEDIUM
- **Evidence**:
  - `registerConnectionListeners()` checks `this.connectionListenersRegistered` flag to prevent duplicates
  - Cleanup in `return () => { ... }` does remove event listeners (line 211-229)
  - But reconnect logic (`connectWebSocket`) may create new WebSocket without properly cleaning old one in all code paths
  - `ws.current` assignment may leave stale listeners if not carefully managed
- **Impact**: Over time, accumulated event listeners may cause memory leaks or duplicate message processing
- **Risk level**: Potential instability over very long sessions

### Risk 7: 360° Track Replacement Cleanup Gaps
- **File**: `VideoRoom.jsx` (`handleUse360Video`, `handleReturnToCamera`)
- **Severity**: MEDIUM
- **Evidence**:
  - `handleUse360Video()` replaces video sender track via `sender.replaceTrack(videoTrack)`
  - `handleReturnToCamera()` restores camera track via `sender.replaceTrack(cameraTrack)`
  - Both have recovery paths but may leave temporary resources running
  - `active360CaptureStreamRef.current` may hold tracks that aren't fully stopped on error paths
  - `isActivating360Ref.current` flag prevents concurrent activation but may leave state inconsistent if error occurs before flag reset (in `finally` block)
- **Impact**: Memory leaks, track noise, or failure to restore camera mode after 360° activation error
- **Risk level**: Instability in 360° mode, potential crashes

### Risk 8: WebSocket Signaling Handles All Message Types
- **File**: `backend/tours/consumers.py`, `VideoRoom.jsx` (`handleSignalMessage`)
- **Severity**: MEDIUM
- **Evidence**:
  - `TourConsumer.receive()` broadcasts **all** JSON messages to room group
  - `video_signal` event forwards messages to all participants except sender
  - No message type filtering or routing — SDP offers, ICE candidates, video_format, and app data all share same channel
  - `handleSignalMessage` function location not fully verified in read portion
- **Impact**: Messaging confusion, missed handling for specific message types, potential security concerns with undifferentiated broadcasting
- **Risk level**: Signal handling brittleness

## Moderate Risks (Should Be Addressed)

### Risk 9: Resource Monitor Event Listener Accumulation
- **File**: `network/resourceMonitor.js`
- **Severity**: MEDIUM
- **Evidence**:
  - `initialize()` adds event listeners for visibilitychange, online, offline, focus, blur
  - `destroy()` removes them, but `refresh()` may be called multiple times
  - No guard against re-initialization without prior destruction
- **Impact**: Multiple listeners for same events, double-collection of telemetry
- **Risk level**: Minor performance degradation over time

### Risk 10: Device Capability Detection Stale After Reconnect
- **File**: `network/deviceCapabilityManager.js`, `network/sessionPreparationManager.js`
- **Severity**: MEDIUM
- **Evidence**:
  - Capability detected once at initialization
  - No automatic re-detection on reconnect or network change
  - May report outdated browser/capability info after user switches devices or browsers
- **Impact**: Incorrect sender parameter application, wrong profile selections
- **Risk level**: Suboptimal quality settings after reconnect

### Risk 11: Communication Status Timer Not Cleanly Managed
- **File**: `VideoRoom.jsx` (line 1689-1840)
- **Severity**: MEDIUM
- **Evidence**:
  - `communicationStatusTimerRef.current = setInterval(...)` (line 1689)
  - Cleared in cleanup (line 1129-1132): `clearInterval(communicationStatusTimerRef.current)`
  - But interval may be started multiple times if effect re-runs
  - No check before setting new interval
- **Impact**: Multiple intervals running, doubled diagnostics polling, potential memory issues
- **Risk level**: Performance degradation over time

### Risk 12: no local runtime testing possible
- **File**: Project-wide (per prompt section 15)
- **Severity**: HIGH (for development, not production)
- **Evidence**:
  - Prompt explicitly states: "Local runtime testing is not a usable testing route for this project."
  - "Do not repeatedly instruct the user to test the application locally."
  - Testing requires two mobile devices + deployed instance
- **Impact**: Cannot verify changes locally, must deploy and test on remote devices
- **Risk level**: Development velocity reduced, but acknowledged project constraint

## Low-Level Risks (Long-Term)

### Risk 13: Memory Growth From Unstopped Tracks
- **File**: `VideoRoom.jsx` various track handling
- **Severity**: LOW
- **Evidence**: 
  - Tracks stored in refs (`active360CaptureStreamRef`, `active360VideoTrackRef`)
  - Cleanup in `useEffect` return, but error paths may skip cleanup
  - 360° activation may leave `test360VideoRef` playing without proper cleanup
- **Impact**: Memory growth over many sessions
- **Risk level**: Minor, only affects extreme long-term usage

### Risk 14: VR dispose May Not Clean All Resources
- **File**: `vrEngine.js`, `VideoRoom.jsx` (`disposeVR` calls)
- **Severity**: LOW
- **Evidence**:
  - `disposeVR()` cleans up Three.js resources, event listeners
  - But may not cancel ongoing XR sessions or WebXR frames
  - `animationId` may persist if `cancelAnimationFrame` not called in all paths
- **Impact**: VR resources leaked on tab exit
- **Risk level**: Affects only VR usage path

### Risk 15: SDP Codec Priority May Not Match Browser Preferences
- **File**: `VideoRoom.jsx` (`preferHighQualityCodecs`)
- **Severity**: LOW
- **Evidence**:
  - Forces H.264 > VP9 > VP8 order in SDP
  - H.264 hardware-encoded on phones = best quality + lowest CPU
  - But browser may override or ignore SDP preferences
  - No validation that selected codec is actually used
- **Impact**: Suboptimal codec selection on some browsers/devices
- **Risk level**: Minor quality/CPU impact

# Summary of Prior Implementation Risks

| Rank | Risk | File(s) | Severity | Key Evidence |
|------|------|---------|----------|--------------|
| 1 | Adaptive controller recommendations never applied | `adaptiveController.js`, `networkEngine.js` | CRITICAL | Entire adaptive subsystem is diagnostic-only; no code path applies encoder changes after startup |
| 2 | No post-startup encoder parameter management | `encoderController.js`, `networkEngine.js` | CRITICAL | `applyStartupPreference()` called once; never reapplied |
| 3 | Browser ICE congestion control unopposed | `VideoRoom.jsx`, `connectionGuardian.js` | HIGH | Browser makes independent quality decisions without application cooperation |
| 4 | ICE restart only on connection failure | `VideoRoom.jsx` | HIGH | No ICE restart on quality degradation, only on "failed" state |
| 5 | TURN allocation not refreshed mid-session | `views.py`, `networkEngine.js` | HIGH | 24h TTL, no refresh mechanism |
| 6 | Duplicate event listeners on reconnect | `networkEngine.js`, `VideoRoom.jsx` | MEDIUM | Listener management may have gaps |
| 7 | 360° track replacement cleanup gaps | `VideoRoom.jsx` | MEDIUM | Error paths may leave tracks running |
| 8 | WebSocket handles all message types | `consumers.py`, `VideoRoom.jsx` | MEDIUM | No message type filtering |