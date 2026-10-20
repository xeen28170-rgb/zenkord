/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { UserStore } from "@webpack/common";

import type { ProfileEffectsConfig } from "./types";

export const EFFECTS_KEY = "ZenkordPremium_ProfileEffects";

export const DEFAULT_EFFECTS_CONFIG: ProfileEffectsConfig = {
    enabled: false,
    mode: "preset",
    presetName: "cards-glitch",
    showBanner: false,
    gifUrl: "https://i.imgur.com/b8THXPt.gif",
    gifOpacity: 0.6,
    gifFit: "cover",
    gifBgColor: "#0a0010",
    gifBlendMode: "normal",
    nameEffect: "none",
    glowColor: "#a78bfa",
    chatUsernameEffect: "none",
    memberListEffect: "none",
    profileFont: "none",
    profileDrawing: {
        enabled: true,
        strokes: [],
        updatedAt: 0,
    },
};

export const profileCache = new Map<string, { data: any; ts: number }>();

let inMemoryEffectsConfig: ProfileEffectsConfig | null = null;

export function getCachedEffectsConfig(): ProfileEffectsConfig {
    return inMemoryEffectsConfig ?? DEFAULT_EFFECTS_CONFIG;
}

export async function getLocalEffectsConfig(userId?: string): Promise<ProfileEffectsConfig> {
    const curId = UserStore.getCurrentUser()?.id;
    const uid = userId || curId;
    if (uid) {
        const saved = await DataStore.get<ProfileEffectsConfig>(`${EFFECTS_KEY}_${uid}`);
        if (saved) {
            const res = { ...DEFAULT_EFFECTS_CONFIG, ...saved };
            if (!userId || userId === curId) inMemoryEffectsConfig = res;
            return res;
        }
    }
    if (!userId || userId === curId) {
        const fallback = await DataStore.get<ProfileEffectsConfig>(EFFECTS_KEY);
        const res = { ...DEFAULT_EFFECTS_CONFIG, ...(fallback || {}) };
        inMemoryEffectsConfig = res;
        return res;
    }
    return DEFAULT_EFFECTS_CONFIG;
}

export async function saveLocalEffectsConfig(config: ProfileEffectsConfig): Promise<void> {
    inMemoryEffectsConfig = config;
    const uid = UserStore.getCurrentUser()?.id;
    if (uid) {
        await DataStore.set(`${EFFECTS_KEY}_${uid}`, config);
    }
    await DataStore.set(EFFECTS_KEY, config);
}

/**
 * Nightcord synced this to its own cloud service via OAuth2.
 * Zenkord does not have that backend, so this is a no-op that keeps
 * the drawing manager's call sites working unchanged.
 */
export async function syncOwnDataToCloud(): Promise<boolean> {
    return false;
}
