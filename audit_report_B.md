# Report B — File Responsibilities

## Network Subsystem Files

### `network/adaptiveController.js`
- **Purpose**: Decision engine that observes telemetry and produces profile recommendations
- **Exports**: `AdaptiveController` class
- **Imports**: None (self-contained)
- **Runtime responsibility**: 
  - Maintains history of telemetry samples
  - Analyzes pipeline state, network state, and browser state
  - Selects a profile (HIGH/MEDIUM/LOW) based on evidence
  - **Critically**: Produces recommendations (`encoderAction: "NO_PARAMETER_CHANGE"`, `applyProfile: false`) that are **never applied** to the encoder
  - Diagnostic only — does not modify WebRTC, senders, or ICE
- **Active used**: Yes — but as diagnostic reporter only
- **Profile selection logic**: Preserves HD when stable, downgrades to MEDIUM/LOW under constrained network, respects browser limitations
- **Key finding**: The `createDecision()` method returns `recommendation: { encoderAction: "NO_PARAMETER_CHANGE", applyProfile: false }` — the adaptive controller explicitly states it should NOT change encoder parameters

### `network/encoderController.js`
- **Purpose**: Applies startup encoder preference and adaptive profiles to WebRTC video sender
- **Exports**: `EncoderController` class
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - `applyStartupPreference(peerConnection)`: Applies HD preference once during session start
    - Sets maxBitrate, maxFramerate, scaleResolutionDownBy, degradationPreference
    - Only called once in `NetworkEngine.start()` — never called again
  - `applyProfile(peerConnection, profile)`: Applies adaptive profile to sender
    - Full parameter set including bitrate, framerate, scaleResolutionDownBy
    - **Never called after startup** — no mechanism in NetworkEngine to invoke it
  - `prepareEncodings()`, `getVideoSender()`, `getTrackSettings()`, `supportsMinBitrate()`
  - Maintains `applied`, `lastPlan`, `lastResult` state
- **Active used**: Yes — but only `applyStartupPreference` is called once; `applyProfile` is never invoked after initial startup
- **Key finding**: The `applyProfile()` method is fully implemented but has no invocation path after `NetworkEngine.start()`

### `network/networkEngine.js`
- **Purpose**: Orchestrates the complete network subsystem — telemetry, adaptive controller, encoder controller, support systems
- **Exports**: `NetworkEngine` class
- **Imports**: Telemetry, AdaptiveController, EncoderController, featureToggleManager, deviceCapabilityManager, sessionPreparationManager, connectionGuardian, resourceMonitor
- **Runtime responsibility**:
  - Constructor: Initializes all subsystems (telemetry, adaptiveController, encoderController)
  - `start()`: 
    - Enables support systems
    - Calls `encoderController.applyStartupPreference()` once
    - Starts telemetry interval (every 1000ms)
    - Sets up interval-based `tick()` calls
  - `tick()`: 
    - Collects telemetry via `telemetry.getStats()`
    - Calls `adaptiveController.update(this.lastStats)` — gets diagnostic decision
    - **Critically**: Does NOT call `encoderController.applyProfile()` based on adaptive decision
    - Enriches stats with connection guardian state
    - Builds diagnostics object for VideoRoom component
  - `refreshRuntimeSystems()`: Refreshes connection guardian and resource monitor
  - `registerConnectionListeners()`: Registers ICE/connection state event listeners
  - `unregisterConnectionListeners()`: Cleans up event listeners on stop
  - `stop()`: Stops telemetry, clears intervals, unregisters listeners, resets encoder/adapter
- **Active used**: Yes — is the central orchestrator
- **Key finding**: The `tick()` method computes adaptive decisions but has **no code path** to apply them to the encoder. The adaptive controller's recommendations are computed but discarded.

### `network/connectionGuardian.js`
- **Purpose**: Read-only WebRTC connection state tracker — never modifies WebRTC
- **Exports**: `ConnectionGuardian` class + singleton instance `connectionGuardian`
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - Tracks connectionState, iceConnectionState, iceGatheringState, signalingState
  - Calculates stabilityState based on duration thresholds (warmingUp: 4s, stable: 15s)
  - Records transitions and durations
  - Exposes diagnostics: isConnected(), isConnecting(), isDisconnected(), isFailed(), getConnectionQuality()
  - **Critically**: Never calls restartIce(), never changes bitrate, never modifies encoder settings
  - Read-only tracker that exposes state for other components to consume
- **Active used**: Yes — registered as event listeners on peerConnection, exposed in diagnostics
- **Key finding**: Pure observer — cannot influence communication quality

### `network/deviceCapabilityManager.js`
- **Purpose**: Read-only device and browser capability detector
- **Exports**: `DeviceCapabilityManager` class + singleton instance `deviceCapabilityManager`
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - Detects browser, hardware concurrency, device memory, mobile/desktop
  - Detects WebRTC capabilities (senderParameters, receiverStats, transceiver, WebCodecs)
  - Detects media capabilities, browser capabilities, performance capabilities
  - Gets quality hints (canPrefer720p, preserveHdByDefault, startupEncoderProfile)
  - **Critically**: Never modifies WebRTC, never changes encoder settings
  - Read-only capability reporting
- **Active used**: Yes — consulted by BrowserController, SessionPreparationManager, NetworkEngine
- **Key finding**: Provides evidence about whether the browser supports sender parameters, but does not itself apply any settings

### `network/browserController.js`
- **Purpose**: Browser-cooperative controller — never fights the browser, only reports
- **Exports**: `BrowserController` class
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - `applyToStream(stream, intent)`: Applies contentHint to video track (motion/detail)
  - `inspectVideoTrack(videoTrack)`: Returns resolution, fps, capability inspection
  - `reviewTelemetry(telemetry)`: Analyzes telemetry for encoding issues
  - `getRecommendation(state)`: Returns recommendation object (WAIT_FOR_BROWSER_RECOVERY, ENCODER_STUCK_LOW, HOLD_STABLE, OBSERVE)
  - **Critically**: Never modifies WebRTC, never changes bitrate, never restarts ICE, never replaces tracks, never calls sender.setParameters()
  - Only applies `contentHint` to tracks and reports diagnostics
- **Active used**: Yes — invoked in `VideoRoom.jsx setupWebRTC()` via `browserControllerRef.current.applyToStream()`
- **Key finding**: Has "ENCODER_STUCK_LOW" detection with `recoveryDelay: 15000ms` threshold, but the VideoRoom component only logs the recommendation, never acts on it

### `network/featureToggleManager.js`
- **Purpose**: Central place to enable/disable optional communication-engine features
- **Exports**: `FeatureToggleManager` class + singleton instance `featureToggleManager`
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - Stores boolean features for engine selection (legacy vs V2)
  - `enableCoreSupportSystems()` enables: deviceCapabilityManager, sessionPreparationManager, connectionGuardian, resourceMonitor
  - `useCommunicationEngineV2()` / `useLegacyNetworkEngine()` toggle between engine modes
  - **Critically**: MUST NOT contain business logic — only stores feature states
- **Active used**: Yes — NetworkEngine checks `featureToggleManager.isEnabled()` before running subsystems
- **Key finding**: Current mode appears to be `legacyNetworkEngine` (feature toggles are mostly disabled); core support systems are enabled individually

### `network/resourceMonitor.js`
- **Purpose**: Observes browser and device resources — never modifies WebRTC
- **Exports**: `ResourceMonitor` class + singleton instance `resourceMonitor`
- **Imports**: None (self-contained)
- **Runtime responsibility**:
  - Collects: hardwareConcurrency, deviceMemory, online status, visibilityState, connection info, memory, performance
  - Calculates resource pressure score (0-100)
  - Handles visibility/online/focus/blur events
  - `refresh()`: Collects current snapshot
  - `destroy()`: Cleans up event listeners
  - **Critically**: Never modifies WebRTC, never changes encoder settings, never restarts ICE
  - Pure observer resource snapshot
- **Active used**: Yes — enabled in NetworkEngine, exposed in diagnostics
- **Key finding**: Provides resource context but has no quality intervention capability

### `network/sessionPreparationManager.js`
- **Purpose**: Readiness checker for browser environment
- **Exports**: `SessionPreparationManager` class + singleton instance `sessionPreparationManager`
- **Imports**: deviceCapabilityManager
- **Runtime responsibility**:
  - `prepare()`: Runs checks (secure context, online, mediaDevices, webRTC, senderParameters, browser support)
  - Builds issues, warnings, recommendations
  - `isReady()`: Returns whether environment is ready to start
  - `supportsEncoderControl()`: Returns whether senderParameters are supported
  - **Critically**: Never modifies WebRTC, never captures media, never changes encoder settings
  - Reports readiness state for session start prevention
- **Active used**: Yes — consulted before WebRTC setup in some flows
- **Key finding**: Identifies whether senderParameters are supported, but this information is not used to conditionally apply or skip encoder configuration

## Spatial Subsystem Files

### `spatial/SpatialRenderer.js`
- **Purpose**: Three.js WebGL renderer for spatial and 360° video
- **Exports**: `SpatialRenderer` class
- **Imports**: None (self-contained, uses Three.js)
- **Runtime responsibility**:
  - WebGL context initialization with XR compatibility
  - `initialize(canvas)`: Sets up shaders, buffers, renders mode
  - `setRenderMode(mode)`: Switches between "spatial" and "360" render modes
  - `setVideoSource(video)`: Validates equirectangular aspect ratio (2:1), creates video texture
  - `createVideoTexture()`: Uploads video frame to WebGL texture
  - `updateVideoTexture()`: Updates texture on each frame
  - `setDepthCanvas(depthCanvas)`: Optional depth displacement effect
  - `applyDepthToGeometry()`: Applies depth-based vertex displacement
  - `setupXR(session)`: Configures XRWebGLLayer
  - `renderXR(frame, referenceSpace)`: Main XR render loop
  - `drawSpatialSurface()`: Renders spatial video on sphere/plane
  - `render()`: Non-XR render fallback
  - `resize()`: Canvas resize handling
  - `destroy()`: Cleanup WebGL resources
- **Active used**: Yes — initialized in VideoRoom.jsx useEffect, used for both spatial and 360° viewing
- **Key finding**: Validates 360° video aspect ratio (must be 2:1 equirectangular), but does not handle the case where received video is not 2:1

### `spatial/WebXRController.js`
- **Purpose**: WebXR session management and headset pose tracking
- **Exports**: `WebXRController` class
- **Imports**: spatialConfig
- **Runtime responsibility**:
  - `isSupported()`: Checks for navigator.xr and immersive-vr support
  - `startSession()`: Requests WebXR session, configures renderer
  - `updatePose(frame)`: Extracts viewer pose position/orientation
  - `onXRFrame(timestamp, frame)`: Main animation loop callback
  - `stopSession()`: Ends WebXR session
  - `isActive()`: Returns whether session is active
  - `setRenderer(renderer)`: Associates with SpatialRenderer
  - `setSessionEndedCallback(callback)`: Callback for session end
- **Active used**: Yes — initialized in VideoRoom.jsx, can start/stop XR sessions
- **Key finding**: WebXR integration is functional but head tracking may not be reliably connected to video rendering

### `spatial/DepthEngine.js`
- **Purpose**: Depth-related processing and spatial experimentation (name only, limited implementation)
- **Exports**: `DepthEngine` class
- **Key finding**: File exists but may have limited or no active usage — needs verification

### `spatial/spatialConfig.js`
- **Purpose**: Spatial configuration and rendering parameters
- **Exports**: `spatialConfig` object
- **Key finding**: Simple config object with webXR enabled/disabled settings

### `spatial/EquirectangularSynthesizer.js`
- **Purpose**: Synthesizes 360° video from equirectangular source — creates output stream from input
- **Exports**: `EquirectangularSynthesizer` class
- **Runtime responsibility**:
  - Takes source equirectangular video stream
  - Draws video segments onto canvas in quad layout
  - Captures canvas as MediaStream output
  - Outputs modified 360° video track
- **Key finding**: Experimental feature for pseudo-stereo or synthesized 360° from non-equirectangular sources

### `spatial/Synthetic360Scene.js`
- **Purpose**: Generates synthetic 360° scene with horizon, markers, depth map
- **Exports**: `Synthetic360Scene` class
- **Key finding**: Educational/experimental utility, not connected to live video pipeline

## Main Application Pages

### `pages/VideoRoom.jsx`
- **Purpose**: Main video communication component — WebRTC setup, signaling, 360° switching, VR mode
- **Key responsibilities**:
  - Camera/microphone access via `getUserMedia`
  - WebRTC `RTCPeerConnection` management
  - Socket.io/WebSocket signaling message handling
  - 360° video activation/return-to-camera switching
  - VR mode (Three.js immersive viewing)
  - Video format declaration (normal/360) via WebSocket
  - Communication status display
  - Network diagnostics display (via NetworkEngine)
  - Adaptive controller and encoder controller integration
  - **Critical**: Orchestrates all network subsystems but the adaptive decisions are never applied
- **Active used**: Yes — is the main UI component for live tours

### `pages/UserDashboard.jsx`
- **Purpose**: HUD/dashboard interface with city canvas, tour browsing, system status
- **Key responsibilities**: Tour listing, HUD rendering, navigation, system monitoring
- **Active used**: Yes — separate from communication flow

### `pages/GuideDashboard.jsx`
- **Purpose**: Guide creation/management interface
- **Active used**: Yes — for guide-facing operations

## Other Frontend Paths

### `frontend/src/ai/aiService.js`
- **Purpose**: AI question answering service
- **Key finding**: Exists, imports from @huggingface/transformers

### `frontend/src/vr/immersiveVR.js`
- **Purpose**: VR immersive mode logic
- **Key finding**: Exists, used by VideoRoom.jsx VR effects

## Backend Files

### `backend/core/settings.py`
- **Purpose**: Django project settings
- **Key findings**: 
  - Django 5.2.7, Channels, Daphne
  - SQLite3 database (not Supabase as in prompt description)
  - Cloudinary configuration for media
  - CORS allowed all origins
  - ASGI application configured

### `backend/core/asgi.py`
- **Purpose**: ASGI application for Django Channels
- **Key findings**: 
  - WebSocket routing to TourConsumer
  - AuthMiddlewareStack for WebSocket authentication
  - Room name routing: `ws/tours/{room_name}/`

### `backend/core/urls.py`
- **Purpose**: Django URL routing
- **Key findings**: 
  - API endpoints for tours (get_tours, create_tour, end_tour)
  - TURN credentials endpoint
  - Admin interface

### `backend/tours/consumers.py`
- **Purpose**: WebSocket consumer for tour signaling
- **Key findings**: 
  - Simple group messaging — broadcasts all received messages to room group
  - `video_signal` event sends data to all room participants except sender
  - Uses channel layer (InMemoryChannelLayer in dev)
  - **Critical**: Does NOT handle WebRTC signaling (SDP/ICE) — only broadcasts arbitrary JSON messages

### `backend/tours/views.py`
- **Purpose**: Django views for tour API
- **Key findings**: 
  - `get_tours`: List active tours
  - `create_tour`: Create new tour with Cloudinary thumbnail
  - `end_tour`: Mark tour as inactive
  - `create_admin_once`: Create admin user
  - `get_turn_credentials`: **Critical** — fetches Cloudflare TURN ICE credentials
    - Calls `https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers`
    - Returns ICE servers for WebRTC peer connection

### `backend/tours/models.py`
- **Purpose**: Django models for tours, profiles, bookings
- **Key findings**: 
  - `Tour` model: guide, title, description, price, thumbnail, is_active
  - `Profile` model: is_guide, bio
  - `Booking` model: tourist, tour, status

### `backend/tours/routing.py`
- **Purpose**: WebSocket URL routing
- **Key findings**: 
  - `re_path(r'ws/tours/(?P<room_name>[-\w]+)/$', consumers.TourConsumer.as_asgi())`
  - Simple routing, no additional middleware