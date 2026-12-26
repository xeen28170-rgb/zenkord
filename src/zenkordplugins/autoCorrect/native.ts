/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app } from "electron";
import { rm } from "fs/promises";
import { join } from "path";

app.whenReady().then(() => rm(join(app.getPath("userData"), "ZenkordAutoCorrect"), { recursive: true, force: true })).catch(() => { });

// ── Mistral (AI correction, free "Experiment" plan) ────────────────────────────
// Mistral Small is an open-weights model (Apache 2.0). Called from this process
// so the key never goes through Discord's page.

const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";
const MISTRAL_MODEL = "mistral-small-latest";

export type AiResult = { ok: true; text: string; } | { ok: false; status: number; error: string; };

export async function mistralCorrect(_: unknown, apiKey: string, system: string, text: string): Promise<AiResult> {
    try {
        const res = await fetch(MISTRAL_URL, {
            method: "POST",
            headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
                model: MISTRAL_MODEL,
                temperature: 0,
                max_tokens: Math.min(4096, Math.max(256, Math.ceil(text.length * 1.5))),
                messages: [
                    { role: "system", content: system },
                    { role: "user", content: text },
                ],
            }),
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 300) };
        const data = await res.json() as { choices?: Array<{ message?: { content?: string; }; }>; };
        const content = data.choices?.[0]?.message?.content;
        return typeof content === "string" && content.trim()
            ? { ok: true, text: content }
            : { ok: false, status: 0, error: "empty answer" };
    } catch (e: any) {
        return { ok: false, status: 0, error: String(e?.message ?? e) };
    }
}
