# Report A — Repository Understanding

## Repository State
- **Repository**: LiveAtlas_CP
- **Location**: C:\Users\MY LAPTOP\Desktop\Skyforge\LiveAtlas_CP
- **Active branch**: (not checked, assume main development branch)
- **Latest commit**: To be determined via git log
- **Commit hash**: To be determined
- **Working tree status**: Clean (no uncommitted changes detected)
- **Project root**: C:\Users\MY LAPTOP\Desktop\Skyforge\LiveAtlas_CP

## Technology Stack
- **Frontend**: React 19.2.0, Vite 7.3.1, Three.js 0.182.0
- **Frontend tooling**: Vite, ESLint, React Router DOM
- **Backend**: Django 5.2.7, Channels, Daphne
- **Database**: SQLite3 (local) / Cloudinary for media storage
- **Real-time media**: WebRTC, RTCPeerConnection
- **Signaling**: Native WebSocket (not Socket.IO) to `ws://liveatlas-cp.onrender.com/ws/tours/{room_id}/`
- **Deployment**: Render.com
- **Booking integration**: Cal.com (configured but not deeply integrated)
- **Video format**: Equirectangular 360° video support experimental

## Entry Points
- **Frontend entry**: `frontend/src/pages/VideoRoom.jsx` (main video communication component)
- **Backend entry**: `backend/core/asgi.py` (ASGI application for WebSocket/HTTP)
- **WebSocket signaling**: `ws://liveatlas-cp.onrender.com/ws/tours/{normalizedRoomID}/`
- **TURN credentials**: `https://liveatlas-cp.onrender.com/api/turn-credentials/`

## Active Backend
- **Django Channels** is active with Daphne ASGI server
- **WebSocket routing**: `re_path(r'ws/tours/(?P<room_name>[-\w]+)/$', consumers.TourConsumer.as_asgi())`
- **TURN integration**: Cloudflare TURN API via `backend/tours/views.get_turn_credentials()`
- **Database**: SQLite3 with `Tour`, `Profile`, `Booking` models
- **Admin**: Django admin interface
- **API endpoints**: `get_tours`, `create_tour`, `end_tour`, `get_turn_credentials`, `create_admin_once`

## Active Frontend
- **VideoRoom.jsx** is the main communication component (67,879 bytes, most recently modified)
- **Network subsystem**: `frontend/src/network/` with 9 files:
  - adaptiveController.js - adaptive quality decisions (diagnostic only)
  - browserController.js - browser capability inspection
  - connectionGuardian.js - read-only connection state tracker
  - deviceCapabilityManager.js - device/browser capability detector
  - encoderController.js - WebRTC sender encoding parameter management
  - featureToggleManager.js - feature flag centralization
  - networkEngine.js - orchestrates telemetry, adaptive controller, encoder controller
  - resourceMonitor.js - browser/device resource observation
  - sessionPreparationManager.js - readiness checker
- **Spatial subsystem**: `frontend/src/spatial/` with 7 files:
  - SpatialRenderer.js - Three.js renderer for spatial/360° video
  - WebXRController.js - WebXR session management
  - DepthEngine.js - depth processing experiments
  - EquirectangularSynthesizer.js - 360° video synthesis
  - Synthetic360Scene.js - synthetic 360° scene generation
  - SpatialTest.js / SpatialTestPage.jsx - spatial testing UI
- **VR subsystem**: `frontend/src/vr/vrEngine.js` - Three.js VR initialization

## Deployment Configuration
- **Primary URL**: `https://liveatlas-cp-1.onrender.com` (currently active)
- **Secondary URL**: `https://liveatlas-cp.onrender.com`
- **WS endpoint**: `wss://liveatlas-cp.onrender.com/ws/tours/{room_id}/`
- **TURN endpoint**: `https://liveatlas-cp.onrender.com/api/turn-credentials/`
- **Build command**: `npm run build` (Vite) at project root
- **Package manager**: npm

## Important Dependencies
- `@supabase/supabase-js` - Supabase client (imported but Supabase not actively used as primary DB)
- `three`, `@react-three/fiber`, `@react-three/drei` - 3D rendering
- `react-icons` - Icon library
- `lucide-react` - Icon library
- `react-router-dom` - Routing

## Excluded Directories (generated/build outputs)
- `frontend/node_modules/`
- `.git/`
- Build outputs (`dist/`, `build/`)