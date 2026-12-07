/**
 * EncoderController
 *
 * Presentation-safe encoder controller.
 *
 * This module does NOT fight the browser.
 *
 * It applies a startup HD preference and guarded profile changes
 * requested by NetworkEngine. WebRTC remains responsible for
 * real-time congestion control between profile changes.
 *
 * It never:
 * - restarts ICE
 * - creates RTCPeerConnection
 * - replaces tracks
 * - runs its own adaptation loop
 * - forces repeated profile switching
 */

export class EncoderController {
    constructor(options = {}) {
        this.applied = false;
        this.lastPlan = null;
        this.lastResult = null;
        this.lastError = null;

        this.options = {
            maxBitrate: options.maxBitrate || 3800000,
            minBitrate: options.minBitrate || 1200000,
            maxFramerate: options.maxFramerate || 30,
            scaleResolutionDownBy:
                Math.max(
                    1,
                    Number(options.scaleResolutionDownBy) || 1
                ),
            degradationPreference:
                options.degradationPreference || "maintain-resolution"
        };
    }

    async applyStartupPreference(peerConnection) {
        if (!peerConnection) {
            return this.lastResult;
        }

        const sender = this.getVideoSender(peerConnection);

        if (!sender || !sender.track) {
            this.lastResult = {
                applied: false,
                reason: "No video sender available",
                timestamp: Date.now()
            };

            return this.lastResult;
        }

        const trackSettings = this.getTrackSettings(sender.track);
        const plan = this.createStartupPlan(trackSettings);

        try {
            const params = sender.getParameters();

            params.encodings = this.prepareEncodings(params.encodings);

            params.encodings[0] = {
                ...params.encodings[0],
                active: true,
                adaptivePtime: false,
                maxBitrate: plan.maxBitrate,
                maxFramerate: plan.maxFramerate,
                scaleResolutionDownBy: plan.scaleResolutionDownBy,
                priority: "high",
                networkPriority: "high"
            };


            if (this.supportsMinBitrate()) {
                params.encodings[0].minBitrate = plan.minBitrate;
            }



            params.degradationPreference = plan.degradationPreference;

            await sender.setParameters(params);
            
            this.applied = true;


            this.lastPlan = plan;
            this.lastError = null;
            this.lastResult = {
                applied: true,
                reason: "Startup HD preference applied",
                plan,
                timestamp: Date.now()
            };

            console.log(
                `[Encoder] Startup preference applied: ` +
                `${plan.targetWidth}x${plan.targetHeight}, ` +
                `${Math.round(plan.maxBitrate / 1000)} kbps, ` +
                `${plan.maxFramerate} fps`
            );

            return this.lastResult;
        } catch (error) {
            this.lastError = error;
            this.lastResult = {
                applied: false,
                reason: error?.message || "Failed to apply startup encoder preference",
                plan,
                timestamp: Date.now()
            };

            console.warn("[Encoder] Startup preference failed:", error);

            return this.lastResult;
        }
    }



    async applyProfile(peerConnection, profile) {
        if (!peerConnection || !profile) {
            return {
                applied: false,
                reason: "Peer connection or profile unavailable",
                timestamp: Date.now()
            };
        }

        const sender = this.getVideoSender(peerConnection);

        if (!sender || !sender.track) {
            this.lastResult = {
                applied: false,
                reason: "No video sender available",
                timestamp: Date.now()
            };

            return this.lastResult;
        }

        const trackSettings = this.getTrackSettings(sender.track);
        const sourceWidth = Number(trackSettings.width || 0);
        const scaleResolutionDownBy =
            sourceWidth > profile.width
                ? sourceWidth / profile.width
                : 1;

        try {
            const params = sender.getParameters();

            params.encodings = this.prepareEncodings(params.encodings);

            params.encodings[0] = {
                ...params.encodings[0],
                active: true,
                maxBitrate: profile.bitrate,
                maxFramerate: profile.fps,
                scaleResolutionDownBy,
                priority: "high",
                networkPriority: "high"
            };

            // Startup may have set a minimum above a LOW/MEDIUM profile's
            // target. Adaptive profiles must not inherit that constraint.
            delete params.encodings[0].minBitrate;

            params.degradationPreference = "maintain-resolution";

            await sender.setParameters(params);

            this.lastPlan = {
                targetWidth: profile.width,
                targetHeight: profile.height,
                maxBitrate: profile.bitrate,
                maxFramerate: profile.fps,
                scaleResolutionDownBy:
                    params.encodings[0].scaleResolutionDownBy,
                degradationPreference: params.degradationPreference,
                policy: `ADAPTIVE_${profile.name}`,
                allowBrowserAdaptation: true,
                preserveResolution: profile.width >= 1280,
                verifyEncoderResolution: true
            };

            this.applied = true;
            this.lastError = null;

            this.lastResult = {
                applied: true,
                reason: `Adaptive ${profile.name} profile applied`,
                plan: this.lastPlan,
                timestamp: Date.now()
            };

            console.log(
                `[Encoder] Adaptive profile applied: ` +
                `${profile.width}x${profile.height}, ` +
                `${Math.round(profile.bitrate / 1000)} kbps, ` +
                `${profile.fps} fps`
            );

            return this.lastResult;
        } catch (error) {
            this.lastError = error;

            this.lastResult = {
                applied: false,
                reason:
                    error?.message ||
                    "Failed to apply adaptive encoder profile",
                timestamp: Date.now()
            };

            console.warn(
                "[Encoder] Adaptive profile failed:",
                error
            );

            return this.lastResult;
        }
    }

    createStartupPlan(trackSettings = {}) {
        const captureWidth = Number(trackSettings.width || 0);
        const captureHeight = Number(trackSettings.height || 0);

        const captureIsHd =
            captureWidth >= 1280 &&
            captureHeight >= 720;

        return {
            targetWidth: captureIsHd ? 1280 : captureWidth || 1280,
            targetHeight: captureIsHd ? 720 : captureHeight || 720,

            captureWidth,
            captureHeight,
            captureIsHd,

            maxBitrate: this.options.maxBitrate,
            minBitrate: this.options.minBitrate,
            maxFramerate: this.options.maxFramerate,
            scaleResolutionDownBy: this.options.scaleResolutionDownBy,
            degradationPreference: this.options.degradationPreference,

            policy: captureIsHd
                ? "PRESERVE_HD_CAPTURE"
                : "USE_CAPTURE_NATIVE",

            allowBrowserAdaptation: true,

            preserveResolution: captureIsHd,

            verifyEncoderResolution: true
        };
    }

    getVideoSender(peerConnection) {
        if (typeof peerConnection.getSenders !== "function") {
            return null;
        }

        return peerConnection
            .getSenders()
            .find((sender) => sender.track?.kind === "video") || null;
    }

    getTrackSettings(track) {
        if (!track || typeof track.getSettings !== "function") {
            return {};
        }

        return track.getSettings() || {};
    }

    prepareEncodings(encodings) {
        if (!Array.isArray(encodings) || encodings.length === 0) {
            return [{}];
        }

        return encodings;
    }

    supportsMinBitrate() {
        return true;
    }

    wasApplied() {
        return this.applied;
    }

    getLastPlan() {
        return this.lastPlan;
    }

    getLastResult() {
        return this.lastResult;
    }

    getLastError() {
        return this.lastError;
    }

    getDiagnostics() {
        return {
            applied: this.applied,
            lastPlan: this.lastPlan,
            lastResult: this.lastResult,
            lastError: this.lastError
                ? this.lastError.message || String(this.lastError)
                : null
        };
    }

    verifyEncoderState(trackSettings = {}) {

        const width = Number(trackSettings.width || 0);
        const height = Number(trackSettings.height || 0);

        return {

            captureIsHd:
                width >= 1280 &&
                height >= 720,

            captureWidth: width,

            captureHeight: height,

            expectedWidth:
                this.lastPlan?.targetWidth ?? width,

            expectedHeight:
                this.lastPlan?.targetHeight ?? height,

            matchesPlan:
                width === (this.lastPlan?.targetWidth ?? width) &&
                height === (this.lastPlan?.targetHeight ?? height)

        };

    }

    reset() {
        this.applied = false;
        this.lastPlan = null;
        this.lastResult = null;
        this.lastError = null;
    }
}

export default EncoderController;