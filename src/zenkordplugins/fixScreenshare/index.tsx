/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import definePlugin from "@utils/types";
import { FluxDispatcher, MediaEngineStore } from "@webpack/common";

function fixEngine() {
    try {
        // The store is created lazily by Discord, so it may legitimately not be
        // available yet when this runs (e.g. before the first voice connection).
        if (typeof (MediaEngineStore as any)?.getMediaEngine !== "function") return;

        const engine = MediaEngineStore.getMediaEngine();
        if (!engine) return;

        // Some Discord builds expose a reconfiguration hook; use it when present.
        if (typeof (engine as any).reconfigure === "function") {
            console.log("[FixScreenshare] Forcing media engine reconfiguration...");
            (engine as any).reconfigure();
        }
    } catch (e) {
        console.error("[FixScreenshare] Error during engine fix:", e);
    }
}

const handleVoiceChannelSelect = () => {
    // Small delay to let Discord settle after joining voice
    setTimeout(fixEngine, 1000);
};

export default definePlugin({
    name: "FixScreenshare",
    description: "Fixes infinite loading and crashes on screenshare after reload (Ctrl+R) by forcing module re-initialization.",
    authors: [{ name: "Zenkord", id: 0n }],
    required: true,

    start() {
        console.log("[FixScreenshare] Mandatory fix starting...");

        // Run immediately and after a short delay to ensure Discord is ready
        fixEngine();
        setTimeout(fixEngine, 5000);
        setTimeout(fixEngine, 15000);

        // Listen for voice channel joins to re-apply fix
        FluxDispatcher.subscribe("VOICE_CHANNEL_SELECT", handleVoiceChannelSelect);
    },

    stop() {
        FluxDispatcher.unsubscribe("VOICE_CHANNEL_SELECT", handleVoiceChannelSelect);
    }
});
