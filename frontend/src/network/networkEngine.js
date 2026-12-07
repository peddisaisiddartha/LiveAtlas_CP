import { Telemetry } from "./telemetry";
import { AdaptiveController } from "./adaptiveController";
import { EncoderController } from "./encoderController";
import featureToggleManager from "./featureToggleManager";
import deviceCapabilityManager from "./deviceCapabilityManager";
import sessionPreparationManager from "./sessionPreparationManager";
import connectionGuardian from "./connectionGuardian";
import resourceMonitor from "./resourceMonitor";

const PROFILE_RANK = Object.freeze({
    LOW: 0,
    MEDIUM: 1,
    HIGH: 2
});

export class NetworkEngine {
    constructor(peerConnection, options = {}) {
        this.peerConnection = peerConnection;

        this.options = {
            telemetryIntervalMs: options.telemetryIntervalMs || 1000,
            applyStartupEncoderPreference:
                options.applyStartupEncoderPreference ?? true,
            adaptiveProfileSettleMs: options.adaptiveProfileSettleMs ?? 4000,
            adaptiveProfileCooldownMs: options.adaptiveProfileCooldownMs ?? 15000,
            allowAdaptiveEncoding:
                typeof options.allowAdaptiveEncoding === "function"
                    ? options.allowAdaptiveEncoding
                    : () => true,
            engineVersion: options.engineVersion || "BROWSER_COOPERATIVE_PRESENTATION"
        };

        this.telemetry = new Telemetry(peerConnection);
        this.adaptiveController = new AdaptiveController();
        this.encoderController = new EncoderController(options.encoder || {});

        this.featureToggleManager = featureToggleManager;
        this.deviceCapabilityManager = deviceCapabilityManager;
        this.sessionPreparationManager = sessionPreparationManager;
        this.connectionGuardian = connectionGuardian;
        this.resourceMonitor = resourceMonitor;

        this.started = false;
        this.interval = null;

        this.currentProfile = "HIGH";
        this.appliedProfileName = null;
        this.pendingProfileName = null;
        this.pendingProfileSince = 0;
        this.lastProfileAttemptAt = 0;
        this.adaptiveEncodingNeedsSync = false;
        this.tickInProgress = false;
        this.lastStats = null;
        this.lastDiagnostics = null;
        this.lastEncoderResult = null;

        this.connectionListenersRegistered = false;
        this.connectionHandlers = {};
    }

    async start() {
        if (!this.peerConnection || this.started) {
            return;
        }

        this.started = true;

        this.enableSupportSystems();
        await this.initializeSupportSystems();
        this.registerConnectionListeners();

        this.telemetry.start();

        if (this.options.applyStartupEncoderPreference) {
            this.lastEncoderResult =
                await this.encoderController.applyStartupPreference(
                    this.peerConnection
                );

            if (this.lastEncoderResult?.applied) {
                this.appliedProfileName = this.currentProfile;
                this.lastProfileAttemptAt = Date.now();
            }
        }

        this.interval = setInterval(() => {
            this.tick();
        }, this.options.telemetryIntervalMs);
    }

    enableSupportSystems() {
        this.featureToggleManager.enableCoreSupportSystems?.();

        this.featureToggleManager.enable("deviceCapabilityManager");
        this.featureToggleManager.enable("sessionPreparationManager");
        this.featureToggleManager.enable("connectionGuardian");
        this.featureToggleManager.enable("resourceMonitor");
    }

    async initializeSupportSystems() {
        if (this.featureToggleManager.isEnabled("deviceCapabilityManager")) {
            this.deviceCapabilityManager.refresh();
        }

        if (this.featureToggleManager.isEnabled("sessionPreparationManager")) {
            await this.sessionPreparationManager.prepare();
        }

        if (this.featureToggleManager.isEnabled("resourceMonitor")) {
            this.resourceMonitor.refresh();
        }

        if (this.featureToggleManager.isEnabled("connectionGuardian")) {
            this.connectionGuardian.update(this.getPeerConnectionState());
        }
    }

    async tick() {
        if (!this.started || !this.peerConnection || this.tickInProgress) {
            return;
        }

        this.tickInProgress = true;

        try {
            const stats = this.telemetry.getStats();

            if (!stats || stats.timestamp === undefined) {
                return;
            }

            this.refreshRuntimeSystems();

            this.lastStats = this.enrichStats(stats);

            const adaptiveDecision =
                this.adaptiveController.update(this.lastStats);

            try {
                await this.applyAdaptiveProfile(adaptiveDecision);
            } catch (error) {
                console.warn("[NetworkEngine] Adaptive profile update failed:", error);
            }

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

                adaptiveDecision,
            };
        } finally {
            this.tickInProgress = false;
        }
    }

    async applyAdaptiveProfile(decision) {
        const profile = decision?.profile;

        if (!this.options.allowAdaptiveEncoding()) {
            this.adaptiveEncodingNeedsSync = true;
            this.clearPendingProfile();
            return;
        }

        if (this.adaptiveEncodingNeedsSync) {
            // A 360° source may have applied its own sender parameters.
            // Reconcile once when normal-camera adaptation becomes available.
            this.adaptiveEncodingNeedsSync = false;
            this.appliedProfileName = null;
        }

        if (
            !decision?.recommendation?.applyProfile ||
            !profile?.name ||
            PROFILE_RANK[profile.name] === undefined
        ) {
            this.clearPendingProfile();
            return;
        }

        const connectionState = this.peerConnection?.connectionState;
        const iceState = this.peerConnection?.iceConnectionState;
        const connected =
            connectionState === "connected" ||
            iceState === "connected" ||
            iceState === "completed";

        const framesEncoded = Number(
            this.lastStats?.encoding?.framesEncoded ||
            this.lastStats?.framesEncoded ||
            0
        );

        if (!connected || framesEncoded <= 0) {
            this.clearPendingProfile();
            return;
        }

        const currentName = this.appliedProfileName;

        if (currentName === profile.name) {
            this.clearPendingProfile();
            return;
        }

        const isUpgrade =
            currentName &&
            PROFILE_RANK[profile.name] > PROFILE_RANK[currentName];

        // Never probe upwards while transport or device resources are constrained.
        if (
            isUpgrade &&
            (
                !decision.network?.stable ||
                decision.browser?.cpuLimited ||
                decision.browser?.bandwidthLimited
            )
        ) {
            this.clearPendingProfile();
            return;
        }

        const now = Date.now();

        if (this.pendingProfileName !== profile.name) {
            this.pendingProfileName = profile.name;
            this.pendingProfileSince = now;
            return;
        }

        if (
            now - this.pendingProfileSince <
                this.options.adaptiveProfileSettleMs ||
            (
                this.lastProfileAttemptAt &&
                now - this.lastProfileAttemptAt <
                    this.options.adaptiveProfileCooldownMs
            )
        ) {
            return;
        }

        this.lastProfileAttemptAt = now;
        this.lastEncoderResult = await this.encoderController.applyProfile(
            this.peerConnection,
            profile
        );

        if (this.lastEncoderResult?.applied) {
            this.appliedProfileName = profile.name;
            this.currentProfile = profile.name;
        }

        this.clearPendingProfile();
    }

    recordExternalProfile(profileName) {
        if (PROFILE_RANK[profileName] === undefined) {
            return;
        }

        // Camera restoration and camera switching apply normal-camera
        // settings outside the adaptive loop. Keep ownership synchronized.
        this.appliedProfileName = profileName;
        this.currentProfile = profileName;
        this.lastProfileAttemptAt = Date.now();
        this.adaptiveEncodingNeedsSync = false;
        this.clearPendingProfile();
    }

    clearPendingProfile() {
        this.pendingProfileName = null;
        this.pendingProfileSince = 0;
    }

    enrichStats(stats) {
        const connectionState = this.connectionGuardian.getState?.() || {};

        return {
            ...stats,

            connectionState:
                connectionState.connectionState ||
                this.peerConnection.connectionState,

            iceConnectionState:
                connectionState.iceConnectionState ||
                this.peerConnection.iceConnectionState,

            iceGatheringState:
                connectionState.iceGatheringState ||
                this.peerConnection.iceGatheringState,

            signalingState:
                connectionState.signalingState ||
                this.peerConnection.signalingState,

            connectionStabilityState:
                connectionState.stabilityState || "UNKNOWN",

            connectionDuration:
                connectionState.connectionDuration || 0
        };
    }

    refreshRuntimeSystems() {
        if (this.featureToggleManager.isEnabled("resourceMonitor")) {
            this.resourceMonitor.refresh();
        }

        if (this.featureToggleManager.isEnabled("connectionGuardian")) {
            this.connectionGuardian.update(this.getPeerConnectionState());
        }
    }

    registerConnectionListeners() {
        if (
            !this.featureToggleManager.isEnabled("connectionGuardian") ||
            this.connectionListenersRegistered ||
            !this.peerConnection
        ) {
            return;
        }

        this.connectionHandlers.connectionState = () => {
            this.connectionGuardian.update({
                connectionState: this.peerConnection.connectionState
            });
        };

        this.connectionHandlers.iceConnectionState = () => {
            this.connectionGuardian.update({
                iceConnectionState: this.peerConnection.iceConnectionState
            });
        };

        this.connectionHandlers.iceGatheringState = () => {
            this.connectionGuardian.update({
                iceGatheringState: this.peerConnection.iceGatheringState
            });
        };

        this.connectionHandlers.signalingState = () => {
            this.connectionGuardian.update({
                signalingState: this.peerConnection.signalingState
            });
        };

        this.peerConnection.addEventListener(
            "connectionstatechange",
            this.connectionHandlers.connectionState
        );

        this.peerConnection.addEventListener(
            "iceconnectionstatechange",
            this.connectionHandlers.iceConnectionState
        );

        this.peerConnection.addEventListener(
            "icegatheringstatechange",
            this.connectionHandlers.iceGatheringState
        );

        this.peerConnection.addEventListener(
            "signalingstatechange",
            this.connectionHandlers.signalingState
        );

        this.connectionListenersRegistered = true;
    }

    unregisterConnectionListeners() {
        if (!this.connectionListenersRegistered || !this.peerConnection) {
            return;
        }

        this.peerConnection.removeEventListener(
            "connectionstatechange",
            this.connectionHandlers.connectionState
        );

        this.peerConnection.removeEventListener(
            "iceconnectionstatechange",
            this.connectionHandlers.iceConnectionState
        );

        this.peerConnection.removeEventListener(
            "icegatheringstatechange",
            this.connectionHandlers.iceGatheringState
        );

        this.peerConnection.removeEventListener(
            "signalingstatechange",
            this.connectionHandlers.signalingState
        );

        this.connectionListenersRegistered = false;
        this.connectionHandlers = {};
    }

    getPeerConnectionState() {
        return {
            connectionState: this.peerConnection.connectionState,
            iceConnectionState: this.peerConnection.iceConnectionState,
            iceGatheringState: this.peerConnection.iceGatheringState,
            signalingState: this.peerConnection.signalingState
        };
    }

    getCurrentProfile() {
        return (
            this.adaptiveController.profiles[this.currentProfile] ||
            this.adaptiveController.getCurrentProfile()
        );
    }

    getCurrentProfileName() {
        return this.currentProfile;
    }

    getLastStats() {
        return this.lastStats;
    }

    getLastDecision() {
        return this.adaptiveController.getLastDecision();
    }

    getDiagnostics() {
        return this.lastDiagnostics || {
            timestamp: Date.now(),
            engineVersion: this.options.engineVersion,
            profile: this.currentProfile,
            telemetry: this.telemetry.getStats(),
            adaptive: this.adaptiveController.getDiagnostics(),
            encoder: this.encoderController.getDiagnostics(),
            connection: this.connectionGuardian.getDiagnostics?.() || null,
            resource: this.resourceMonitor.getDiagnostics?.() || null,
            device: this.deviceCapabilityManager.getDiagnostics?.() || null
        };
    }

    stop() {
        this.started = false;

        this.telemetry.stop();

        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }

        this.unregisterConnectionListeners();

        if (this.featureToggleManager.isEnabled("connectionGuardian")) {
            this.connectionGuardian.reset();
        }

        if (this.featureToggleManager.isEnabled("resourceMonitor")) {
            this.resourceMonitor.destroy();
        }

        this.encoderController.reset();

        this.lastStats = null;
        this.lastDiagnostics = null;
        this.lastEncoderResult = null;
        this.appliedProfileName = null;
        this.lastProfileAttemptAt = 0;
        this.adaptiveEncodingNeedsSync = false;
        this.clearPendingProfile();
    }
}

export default NetworkEngine;