# Report D — Network Diagnosis

## 1. Telemetry Measurement Sources

### `telemetry.js` — Truth-Only WebRTC Diagnostics

The Telemetry class is the primary source of network-quality measurements. It reads data from `RTCPeerConnection.getStats()` and separates it into categories.

### Captured Metrics (from `createEmptyTelemetry()` and `finalize()`):

#### Transmission (Outbound)
- `rtt` — currentRoundTripTime from selected candidate pair
- `pathRtt` — same as rtt (estimated from candidate pair)
- `jitter` — from inbound RTCP reports
- `packetLoss` — fractionLost from inbound reports, or calculated from packetsLost/packetsReceived
- `availableOutgoingBitrate` — from candidate pair `availableOutgoingBitrate`
- `actualBitrate` — calculated from bytesSent delta over time (bitrate report)
- `localCandidateType` — host/srflx/relay/prflx
- `remoteCandidateType` — same
- `localProtocol` — UDP/TCP
- `remoteProtocol` — UDP/TCP

#### Reception (Inbound)
- `width`/`height` — frameWidth/frameHeight from inbound-rtp
- `fps` — framesPerSecond from inbound-rtp
- `framesReceived` — cumulative frames received
- `framesDecoded` — cumulative frames decoded
- `framesDropped` — cumulative frames dropped (rendering)
- `bytesReceived` — cumulative bytes received
- `packetsReceived` — cumulative packets received
- `packetsLost` — cumulative packets lost
- `jitter` — from inbound-rtp jitter report
- `jitterBufferDelay` — jitter buffer delay
- `jitterBufferEmittedCount` — emitted count from jitter buffer
- `averageJitterBufferDelay` — jitterBufferDelay / jitterBufferEmittedCount
- `actualBitrate` — calculated from bytesReceived delta over time

#### Encoding (Outbound)
- `width`/`height` — frameWidth/frameHeight from outbound-rtp
- `framesEncoded` — cumulative frames encoded
- `bytesSent` — cumulative bytes sent
- `targetBitrate` — from outbound-rtp
- `maxBitrate` — from outbound-rtp (may be browser-adjusted)
- `actualBitrate` — calculated from bytesSent delta
- `qualityLimitation` — qualityLimitationReason (cpu/bandwidth/none)
- `qualityLimitationDurations` — cpu/bandwidth/other durations
- `totalEncodeTime` — cumulative encode time
- `averageEncodeTime` — totalEncodeTime / framesEncoded
- `framesPerSecond` — calculated from framesEncoded/rate
- `encoderImplementation` — report.encoderImplementation
- `powerEfficientEncoder` — report.powerEfficientEncoder

#### Capture (Camera)
- `width`/`height` — from media-source reports
- `fps` — framesPerSecond from media-source

#### Rendering
- `framesDropped` — from report.framesDropped
- `freezeCount` — from report.freezeCount
- `totalFreezesDuration` — from report.totalFreezesDuration

#### Resolution Status
- `capture`, `encoded`, `received` — resolution strings
- `status` — "ALIGNED", "CAPTURE_ENCODER_MISMATCH", "ENCODER_RECEIVER_MISMATCH", "UNKNOWN"

### 2. Adaptive Controller Invocation Path

#### `networkEngine.js` — `tick()` method (lines 96-136)

```javascript
tick() {
    if (!this.started || !this.peerConnection || this.tickInProgress) return;
    this.tickInProgress = true;
    
    const stats = this.telemetry.getStats();           // ← getStats every 1000ms
    if (!stats || stats.timestamp === undefined) return;
    
    this.refreshRuntimeSystems();
    this.lastStats = this.enrichStats(stats);
    
    const adaptiveDecision = this.adaptiveController.update(this.lastStats);  // ← UPDATES adaptive controller
    
    this.currentProfile = adaptiveDecision?.profile?.name || this.currentProfile;
    
    this.lastDiagnostics = {
        timestamp: Date.now(),
        engineVersion: this.options.engineVersion,
        profile: this.currentProfile,
        telemetry: this.lastStats,
        adaptive: this.adaptiveController.getDiagnostics(),
        encoder: this.encoderController.getDiagnostics(),
        connection: this.connectionGuardian.getDiagnostics?.() || null,
        resource: this.resourceMonitor.getDiagnostics?.() || null,
        device: this.deviceCapabilityManager.getDiagnostics?.() || null,
        adaptiveDecision,                                    // ← adaptive decision ADDED to diagnostics
    };
    
    this.tickInProgress = false;
}
```

#### Critical Finding: **Adaptive decision is computed but NEVER applied**

The `adaptiveDecision` object contains:
- `profile` — selected profile (HIGH/MEDIUM/LOW)
- `recommendation` — `{ encoderAction: "NO_PARAMETER_CHANGE", networkAction: "NO_ACTION", browserAction: "ALLOW_NATIVE_ADAPTATION", applyProfile: false }`
- `pipeline`, `network`, `browser` analysis

But **`NetworkEngine.tick()` does not call `encoderController.applyProfile()`** based on this decision. The adaptive controller's entire purpose is diagnostic — it reports on quality but has no code path to influence the encoder.

### 3. Whether Adaptation Is Applied

#### NO — adaptation is not applied after startup.

Evidence:

1. **`NetworkEngine.start()`** (lines 44-67):
   - Calls `encoderController.applyStartupPreference()` **once**
   - Starts telemetry interval
   - Does NOT set up any mechanism to re-apply encoder parameters

2. **`NetworkEngine.tick()`** (lines 96-136):
   - Calls `adaptiveController.update(this.lastStats)` 
   - Gets diagnostic profile and recommendation
   - **Does not call `encoderController.applyProfile()`** based on adaptive decision
   - Updates `this.currentProfile` from adaptive decision (for display only)
   - Builds diagnostics object for UI, but encoder settings unchanged

3. **`EncoderController` state**:
   - `applyStartupPreference()` sets `this.applied = true`
   - After that, `applyProfile()` exists but is **never invoked**
   - `getDiagnostics()` reports `applied: true` from startup, but no subsequent applications

4. **`BrowserController` detection**:
   - Has "ENCODER_STUCK_LOW" recommendation action (line 296-300 in browserController.js)
   - But `VideoRoom.jsx` only logs it (line 1702-1706): 
     ```javascript
     if (browserReview?.recommendation?.action === "ENCODER_STUCK_LOW") {
       console.log("[BrowserController]", browserReview.recommendation.reason);
     }
     ```
   - **Never acts** on the recommendation

### 4. Sender Parameter Invocation Path

#### Existing paths for applying encoder parameters:

1. **`EncoderController.applyStartupPreference(peerConnection)`** — called once in `NetworkEngine.start()`
2. **`EncoderController.applyProfile(peerConnection, profile)`** — exists but **never called after startup**
3. **`BrowserController.applyToStream(stream, intent)`** — applies `contentHint` only, NOT encoder parameters
4. **`VideoRoom.jsx` direct sender parameter changes** — in `handleUse360Video()` and `handleReturnToCamera()` (lines 391-434, 547-562), sender parameters are modified via `sender.setParameters(params)` — but these are 360° mode specific, not adaptive quality response

#### Missing path:
- No code path exists to adapt encoder parameters in response to changing network conditions after startup

### 5. ICE Path Stability

#### Current ICE management:

1. **Candidate gathering**: Cloudflare TURN ICE servers fetched at session start
2. **Candidate pair selection**: Browser selects based on priority (host > srflx > prflx > relay)
3. **ICE state changes**: Monitored via `oniceconnectionstatechange` (VideoRoom.jsx line 1485)
4. **ICE restart**: Only on `iceConnectionState === "failed"` (lines 1607-1647)
   - Creates new offer with `iceRestart: true`
   - Sends offer via WebSocket
   - **Not triggered** on quality degradation, only on connection failure

#### ICE stability issues:

- **No ICE restart on network degradation**: If the selected candidate pair becomes congested (e.g., TURN relay fills up), there's no mechanism to restart ICE and find a new path
- **Single ICE restart attempt**: The code has a guard `if (iceRestartTimerRef.current) return;` preventing multiple restarts, but only triggers on "failed" state
- **No candidate re-gathering**: If network changes (e.g., user switches from WiFi to cellular), ICE candidates are not regenerated

### 6. Packet Loss Analysis

#### From telemetry measurements:

The historical observations mentioned in the prompt reported:
- Inbound video packets lost: 884
- Audio packets discarded: 627
- Video freezes: 66
- WebRTC RTT: Approximately 341 ms
- Available outgoing bitrate: Fell from ~5 Mbps to 100 kbps

#### Current measurement fields available:

From `telemetry.getStats()` → `transmission`:
- `packetLoss` — packet loss ratio
- `rtt` — round trip time in seconds
- `jitter` — jitter in seconds
- `availableOutgoingBitrate` — available bitrate in bps
- `actualBitrate` — actual sent bitrate in bps

From `telemetry.getStats()` → `reception`:
- `packetsLost` — cumulative lost
- `packetsReceived` — cumulative received
- `jitter` — inbound jitter
- `freezeCount` — freeze events
- `totalFreezesDuration` — total freeze time

#### Diagnosis approach (from prompt section 9):

Suggested checkpoints for real-world testing:
- Immediately after connection
- After 2 minutes
- After 5 minutes
- After 10 minutes
- After 20 minutes
- When degradation begins
- During degradation
- After recovery

Required metrics with timestamps, source, units, participant ID, sender/receiver designation.

### 7. Why Quality Deteriorates Over Time

Based on code analysis, the root cause chain is:

1. **Session starts** with `EncoderController.applyStartupPreference()` applying HD bitrate (3.8 Mbps) and framerate (30 FPS) settings
2. **Browser native congestion control** monitors network and may reduce bitrate as conditions change
3. **No adaptive re-application** of encoder parameters — the adaptive controller observes degradation but cannot intervene
4. **Browser may continue reducing** bitrate until quality is SD or lower
5. **System stays at reduced quality** because there's no mechanism to probe up or maintain bitrate
6. **ICE path may also degrade** (e.g., TURN relay congestion) but no ICE restart triggered unless connection fails completely

The key measurable variable that changes before quality deterioration is the **availableOutgoingBitrate** as reported by WebRTC stats — this is what the browser's native congestion control responds to, and it's the metric the adaptive controller watches but cannot act upon.

### 8. Diagnostic Recommendations

To establish baseline measurements, collect at checkpoints:

**Connection immediately after setup:**
- `currentRoundTripTime` — should be ~100-300ms on good networks
- `availableOutgoingBitrate` — should reflect plan/connection speed
- `localCandidateType` — should be host/srflx (not relay) on good networks
- `iceConnectionState` — "connected" or "completed"

**After 5 minutes:**
- `availableOutgoingBitrate` — may have decreased if network conditions changed
- `qualityLimitation` — may be "cpu" or "bandwidth" if browser is limiting
- `packetsLost` / `packetsReceived` — cumulative loss
- `jitter` — may increase on unstable networks

**After 20 minutes:**
- Same metrics — look for sustained degradation
- `connectionDuration` — how long session has been active
- `rtt` — may increase if network path changes

**Key diagnostic question**: What is the value of `availableOutgoingBitrate` at each checkpoint, and does it correlate with the observed video quality degradation?

## Summary of Network Diagnosis

**Root cause**: The adaptive network controller (`AdaptiveController`) produces quality recommendations that are **computationally computed but never applied** to the WebRTC sender. After the initial `applyStartupPreference()` call during session start, browser native WebRTC congestion control manages bitrate entirely without cooperation from the application layer. When network conditions change (especially on mobile), the browser may dramatically reduce bitrate, and the system has no mechanism to maintain or adjust quality.

**Secondary contributors**:
- ICE candidate pair not refreshed on network changes (only on failure)
- TURN allocation not refreshed mid-session
- Browser ICE congestion control may switch to relay path without application awareness
- No sender parameter adaptation in response to changing telemetry