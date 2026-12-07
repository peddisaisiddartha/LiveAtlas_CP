# Report F — Prioritised Action Plan

Based on the complete repository audit, the root cause of the recurring network latency and quality degradation problem has been identified. The following action plan addresses the fundamental issues in order of severity and expected impact.

## Priority 1: Fix Adaptive Controller → Encoder Application Pipeline

### Problem
The `AdaptiveController` produces quality recommendations that are **never applied** to the WebRTC sender. After the initial `applyStartupPreference()` call, the browser's native congestion control manages bitrate unopposed, often reducing quality dramatically as network conditions change on mobile networks.

### Changes Required

#### 1. `network/networkEngine.js` — Apply Adaptive Decisions to Encoder

**Current code (lines 114-118)**:
```javascript
const adaptiveDecision =
    this.adaptiveController.update(this.lastStats);

this.currentProfile =
    adaptiveDecision?.profile?.name || this.currentProfile;
```

**Required change**: After computing the adaptive decision, apply the recommended profile to the encoder if the recommendation indicates a change is needed.

```javascript
const adaptiveDecision =
    this.adaptiveController.update(this.lastStats);

this.currentProfile =
    adaptiveDecision?.profile?.name || this.currentProfile;

// NEW: Apply encoder profile based on adaptive decision
if (adaptiveDecision?.recommendation?.encoderAction !== "NO_PARAMETER_CHANGE") {
    const profileName = adaptiveDecision.profile?.name;
    let profile;
    
    if (profileName === "LOW") {
        profile = {
            width: 640,
            height: 360,
            fps: 20,
            bitrate: 800000
        };
    } else if (profileName === "MEDIUM") {
        profile = {
            width: 960,
            height: 540,
            fps: 24,
            bitrate: 1800000
        };
    } else if (profileName === "HIGH") {
        profile = {
            width: 1280,
            height: 720,
            fps: 30,
            bitrate: 3800000
        };
    }
    
    if (profile) {
        await this.encoderController.applyProfile(
            this.peerConnection, profile
        );
    }
}
```

**Rationale**: This creates the missing application path from the adaptive controller to the encoder. The `applyProfile()` method already exists in `EncoderController` — it just needs to be invoked.

### 2. `network/encoderController.js` — Ensure `applyProfile` Robustness

**Current code**: `applyProfile()` already handles missing peerConnection/profile gracefully and catches errors.

**No code change needed** — the method is complete. The issue was purely that it was never called.

### 3. `VideoRoom.jsx` — Log andExpose Adaptive Decisions

**Add after line 1714** (in the communicationStatusTimer callback):
```javascript
// Log adaptive decisions for diagnostics
if (networkEngineRef.current) {
    const adaptiveDecision = networkEngineRef.current.getLastDecision();
    if (adaptiveDecision) {
        console.log("[Network Adaptive]", {
            state: adaptiveDecision.state,
            profile: adaptiveDecision.profile?.name,
            recommendation: adaptiveDecision.recommendation?.encoderAction,
            reason: adaptiveDecision.reason
        });
    }
}
```

### Expected Impact
- **High**: Enables quality adaptation in response to changing network conditions
- **Risk**: Low — `applyProfile()` already exists and handles errors gracefully
- **Complexity**: Low — ~20 lines of code added across 2 files

---

## Priority 2: Implement ICE Restart on Quality Degradation

### Problem
ICE candidate pair is only restarted when `iceConnectionState === "failed"`. If the network path degrades (e.g., TURN relay becomes congested, signal strength weakens), the connection stays on the degraded path with no recovery.

### Changes Required

#### 1. `network/networkEngine.js` — Expose ICE Restart Method

Add a method to trigger ICE restart from adaptive decisions:

```javascript
async restartICE() {
    if (!this.peerConnection || this.tickInProgress) return;
    
    this.tickInProgress = true;
    try {
        if (
            this.peerConnection.iceConnectionState !== "failed" ||
            !this.peerConnection.restartIce ||
            !ws.current ||
            ws.current.readyState !== WebSocket.OPEN ||
            this.peerConnection.signalingState !== "stable"
        ) {
            return;
        }
        
        const restartOffer = await this.peerConnection.createOffer({
            iceRestart: true,
            offerToReceiveAudio: true,
            offerToReceiveVideo: true,
        });
        
        await this.peerConnection.setLocalDescription(restartOffer);
        
        if (ws.current?.readyState === WebSocket.OPEN) {
            ws.current.send(
                JSON.stringify({
                    type: "offer",
                    offer: restartOffer,
                })
            );
        }
        
        console.log("[ICE Recovery] Restart offer sent for quality recovery");
    } catch (error) {
        console.error("[ICE Recovery] Restart failed:", error);
    } finally {
        this.tickInProgress = false;
    }
}
```

#### 2. `VideoRoom.jsx` — Trigger ICE Restart on Quality Degradation

In the `communicationStatusTimer` callback (around line 1689), add ICE restart logic:

```javascript
// ICE restart on sustained quality degradation
const rttMs = Number(
    telemetry?.transmission?.rtt ??
    telemetry?.rtt ??
    0
);
const jitterMs = Number(
    telemetry?.transmission?.jitter ??
    telemetry?.reception?.jitter ??
    telemetry?.jitter ??
    0
);

const severeNetworkCondition =
    rttMs >= 400 || jitterMs >= 200;

if (severeNetworkCondition && !iceRestartTimerRef.current) {
    console.log("[ICE Recovery] Severe network condition detected, attempting restart");
    iceRestartTimerRef.current = setTimeout(() => {
        iceRestartTimerRef.current = null;
        networkEngineRef.current?.restartICE();
    }, 3000);
}
```

### Expected Impact
- **High**: Enables recovery from transient network path degradation
- **Risk**: Medium — ICE restart may cause brief interruption; guarded by "failed" state check and signaling state check
- **Complexity**: Medium — ~30 lines added across 2 files

---

## Priority 3: Add TURN Credential Refresh Mechanism

### Problem
TURN credentials have a 24-hour TTL but are fetched only once at session start. Long sessions may experience TURN allocation expiration.

### Changes Required

#### 1. `backend/tours/views.py` — Add TURN Credential Refresh Endpoint

Add a refresh endpoint alongside the existing one:

```python
@csrf_exempt
def refresh_turn_credentials(request):
    if request.method != "GET":
        return JsonResponse({"error": "Only GET allowed"}, status=405)
    
    key_id = os.getenv("CLOUDFLARE_TURN_KEY_ID")
    api_token = os.getenv("CLOUDFLARE_TURN_API_TOKEN")
    
    if not key_id or not api_token:
        return JsonResponse(
            {"error": "Cloudflare TURN configuration is missing"},
            status=500,
        )
    
    url = (
        f"https://rtc.live.cloudflare.com/v1/turn/keys/"
        f"{key_id}/credentials/generate-ice-servers"
    )
    
    response = requests.post(
        url,
        headers={
            "Authorization": f"Bearer {api_token}",
            "Content-Type": "application/json",
        },
        json={"ttl": 86400},
        timeout=10,
    )
    
    if not response.ok:
        return JsonResponse(
            {
                "error": "Failed to generate TURN credentials",
                "details": response.text,
            },
            status=response.status_code,
        )
    
    return JsonResponse(response.json())
```

Add URL pattern in `backend/core/urls.py`:
```python
path('api/refresh-turn-credentials/', views.refresh_turn_credentials),
```

#### 2. `frontend/src/pages/VideoRoom.jsx` — Add TURN Refresh Logic

In the `communicationStatusTimer` callback, add periodic TURN refresh:

```javascript
// Refresh TURN credentials every 4 hours (before 24h expiry)
const turnRefreshIntervalRef = useRef(setInterval(async () => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) return;
    
    try {
        const turnResponse = await fetch(
            "https://liveatlas-cp.onrender.com/api/refresh-turn-credentials/",
        );
        
        if (turnResponse.ok) {
            const turnConfig = await turnResponse.json();
            if (turnConfig.iceServers && Array.isArray(turnConfig.iceServers)) {
                // Apply new ICE servers to peer connection
                if (peerConnection.current) {
                    peerConnection.current.addIceServers(turnConfig.iceServers);
                    console.log("[TURN] Credentials refreshed, new ICE servers added");
                }
            }
        }
    } catch (error) {
        console.warn("[TURN Refresh] Failed to refresh credentials:", error);
    }
}, 14400000)); // 4 hours

// Cleanup on unmount
useEffect(() => {
    return () => {
        if (turnRefreshIntervalRef.current) {
            clearInterval(turnRefreshIntervalRef.current);
            turnRefreshIntervalRef.current = null;
        }
    };
}, []);
```

### Expected Impact
- **Medium**: Prevents TURN expiration issues on long sessions
- **Risk**: Low — additional API calls, guarded by 4-hour interval
- **Complexity**: Medium — requires both backend and frontend changes

---

## Priority 4: Fix 360° Track Replacement Cleanup

### Problem
360° track replacement may leave temporary tracks running on error paths, causing memory leaks or audio/video desynchronization.

### Changes Required

#### 1. `VideoRoom.jsx` — Ensure Cleanup in `handleUse360Video`

Modify the `catch` block (around line 486-505) to ensure complete cleanup:

**Current code**:
```javascript
} catch (error) {
    if (trackInstalled) {
        console.warn(
            "[360 Recovery] Activation failed after track replacement. Restoring camera."
        );
        await handleReturnToCamera();
    } else {
        captureStream?.getTracks().forEach((track) => track.stop());
        if (video) {
            video.pause();
        }
    }
} finally {
    isActivating360Ref.current = false;
}
```

**Required change**: Ensure capture stream tracks are always stopped, even if `handleReturnToCamera()` is called:

```javascript
} catch (error) {
    // Always stop capture stream tracks if they were created
    if (captureStream && !trackInstalled) {
        captureStream.getTracks().forEach((track) => track.stop());
    }
    
    if (trackInstalled) {
        console.warn(
            "[360 Recovery] Activation failed after track replacement. Restoring camera."
        );
        await handleReturnToCamera();
    } else {
        captureStream?.getTracks().forEach((track) => track.stop());
        if (video) {
            video.pause();
        }
    }
} finally {
    isActivating360Ref.current = false;
}
```

#### 2. `VideoRoom.jsx` — Same Fix for `handleReturnToCamera`

Ensure the `catch` block properly stops all temporary tracks:

**Current code (line 623-630)**:
```javascript
} catch (error) {
    if (!cameraTrackInstalled) {
        cameraStream?.getTracks().forEach((track) => track.stop());
    }
    console.error("[360 Recovery] Could not restore camera:", error);
} finally {
    setIsReturningToCamera(false);
}
```

**Required change**: Already handles cleanup adequately, but add explicit check for active360CaptureStreamRef:

```javascript
} catch (error) {
    if (!cameraTrackInstalled) {
        cameraStream?.getTracks().forEach((track) => track.stop());
    }
    if (active360CaptureStreamRef.current) {
        active360CaptureStreamRef.current.getTracks().forEach((track) => track.stop());
        active360CaptureStreamRef.current = null;
    }
    console.error("[360 Recovery] Could not restore camera:", error);
} finally {
    setIsReturningToCamera(false);
}
```

### Expected Impact
- **Medium**: Prevents track leaks and ensures clean restoration to camera mode
- **Risk**: Low — cleanup code already exists, just adding missing references
- **Complexity**: Low — ~15 lines added

---

## Priority 5: Add ICE Candidate Pair Monitoring and Reporting

### Problem
No visibility into which ICE candidate pair is selected and whether it's P2P or TURN relay — makes debugging network issues very difficult.

### Changes Required

#### 1. `VideoRoom.jsx` — Enhanced ICE Candidate Logging (already partially present)

The ICE stats handler (lines 1485-1658) already logs ICE candidate pairs but could be enhanced. Ensure it's active and not commented out.

**Verify** the ICE stats handler is present and functional. The code at lines 1485-1658 should remain as-is since it provides valuable diagnostics.

#### 2. Add Real-Time ICE State to Communication Status

In the `communicationStatusTimer` callback (around line 1714), add ICE state info:

```javascript
// ICE state information
const pc = peerConnection.current;
setCommunicationStatus({
    // ... existing fields ...
    iceState: pc?.iceConnectionState || "unknown",
    localCandidate: telemetry?.transmission?.localCandidateType || "unknown",
    remoteCandidate: telemetry?.transmission?.remoteCandidateType || "unknown",
});
```

### Expected Impact
- **Low**: Better debugging visibility
- **Risk**: None — read-only diagnostics
- **Complexity**: Low — ~5 lines added

---

## Priority 6: Ensure Adaptive Controller Profile Is Reflected in UI

### Problem
The adaptive controller selects a profile (HIGH/MEDIUM/LOW) but this is not clearly reflected in the UI communication status, making it difficult to observe adaptation behavior.

### Changes Required

#### 1. `VideoRoom.jsx` — Display Profile in Communication Status

In the communicationStatusTimer callback (around line 1714), ensure profile is displayed:

**Already present code** (lines 1709-1712):
```javascript
const profileName =
    networkEngineRef.current.getCurrentProfileName?.() ||
    diagnostics.profile ||
    "HIGH";
```

**Ensure this is used** in the status display:
```javascript
quality:
    profileName === "HIGH" ? "Excellent"
    : profileName === "MEDIUM" ? "Good"
    : "Basic",
```

This is already present in the code — just verify it's not been removed or overridden.

### Expected Impact
- **Low**: Better observability of adaptation behavior
- **Risk**: None — code already present
- **Complexity**: None — verification only

---

## Implementation Summary

| Priority | Action | Files Affected | Estimated Effort |
|----------|--------|----------------|------------------|
| 1 | Apply adaptive controller decisions to encoder | `network/networkEngine.js`, `network/encoderController.js` | 1-2 hours |
| 2 | ICE restart on quality degradation | `network/networkEngine.js`, `VideoRoom.jsx` | 2-3 hours |
| 3 | TURN credential refresh mechanism | `backend/tours/views.py`, `backend/core/urls.py`, `VideoRoom.jsx` | 2-4 hours |
| 4 | Fix 360° track replacement cleanup | `VideoRoom.jsx` | 1-2 hours |
| 5 | ICE candidate pair monitoring | `VideoRoom.jsx` | 30 min |
| 6 | Ensure profile displayed in UI | `VideoRoom.jsx` | 30 min |

**Total estimated effort**: 7-12 hours

## Critical Success Criteria

After implementing these changes, verify the following:

1. **Adaptive profile is applied**: After 2+ minutes of session, if network conditions degrade, the profile should downgrade from HIGH → MEDIUM → LOW as needed, and the UI should reflect this.

2. **ICE restart works**: If network path degrades (RTT > 400ms, jitter > 200ms), ICE restart should be triggered and the connection should recover.

3. **TURN credentials refresh**: Sessions longer than 4 hours should refresh TURN ICE servers without disconnecting.

4. **360° mode recovery**: If 360° activation fails, the camera should restore cleanly without track leaks.

5. **Build succeeds**: `npm run build` should complete without errors.

## Deployment Testing Protocol

Do not claim success based on build alone. Follow this protocol:

1. Run `npm run build` — confirm success
2. Deploy the application to Render
3. Test with two mobile devices (Device A initiates, Device B joins)
4. Record diagnostics at checkpoints:
   - Immediately after connection
   - After 2 minutes
   - After 5 minutes
   - After 10 minutes
   - After 20 minutes
5. Compare RTT, available bitrate, video quality, freeze count
6. Verify adaptation behavior (profile changes, ICE restart if needed)
7. Test 360° activation and return-to-camera recovery

**Do not claim a feature works because the build succeeded. Deploy and test with real devices.**