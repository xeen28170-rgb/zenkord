/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { definePluginSettings } from "@api/Settings";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { React, showToast, Toasts } from "@webpack/common";

import plugins from "~plugins";

import { askToConfirm } from "./preview";
import { SLANG } from "./slang";
import { isCorrectionOf, keepWordForWord } from "./wordForWord";

const Native = VencordNative.pluginHelpers.AutoCorrect as PluginNative<typeof import("./native")>;

// ── Settings ───────────────────────────────────────────────────────────────────

const settings = definePluginSettings({
    isActive: {
        type: OptionType.BOOLEAN,
        description: "Enable automatic correction",
        default: false,
    },
    language: {
        type: OptionType.SELECT,
        description: "Main language",
        options: [
            { label: "French", value: "fr", default: true },
            { label: "English", value: "en" },
            { label: "Spanish", value: "es" },
            { label: "German", value: "de" },
            { label: "Italian", value: "it" },
            { label: "Portuguese", value: "pt" },
        ],
    },
    preview: {
        type: OptionType.BOOLEAN,
        description: "Show the correction before sending or editing (Enter sends it, Escape goes back to the message). Off: corrected and sent right away",
        default: false,
    },
    mistralApiKey: {
        type: OptionType.STRING,
        description: "Free Mistral API key (console.mistral.ai). Your messages are sent to Mistral to be corrected. Without a key nothing is corrected",
        default: "",
    },
    customWords: {
        type: OptionType.STRING,
        description: "Words that must never be corrected, separated by commas (nicknames, game terms…)",
        default: "",
    },
});

// ── Protected tokens (never sent to / touched by the model) ────────────────────
// Discord mentions, custom emojis, links and code spans are masked before the
// request and restored verbatim afterwards, so the model literally cannot
// alter them (no risk of it "translating" a mention or mangling a URL).

const PROTECTED_REGEXES: RegExp[] = [
    /<a?:\w+:\d+>/g, // custom emoji
    /<@!?\d+>/g, // user mention
    /<@&\d+>/g, // role mention
    /<#\d+>/g, // channel mention
    /https?:\/\/\S+/g, // links
    /```[\s\S]*?```/g, // code block
    /`[^`]+`/g, // inline code
    /<t:-?\d+(?::\w)?>/g, // timestamp
    /<\/[\w -]+:\d+>/g, // slash command mention
    /:\w+:/g, // emoji shortcode
];

// ── Slang / abbreviation whitelist ──────────────────────────────────────────────
// Words a human never actually "misspells" on purpose — internet/SMS shorthand
// that the model must leave completely untouched instead of "fixing" or
// expanding into a full sentence. Matched as whole words, case-insensitive.

const LEGACY_SLANG_WHITELIST = [
    // French — internet / SMS
    "mdr", "mdrr", "mdrrr", "mdrrrr", "ptdr", "xptdr", "jsp", "jss", "jpp", "wsh", "wesh",
    "tkt", "tqt", "dsl", "stp", "svp", "bcp", "cc", "slt", "bjr", "bsr", "bg", "gg", "ggwp",
    "wp", "ez", "rip", "osef", "askip", "chelou", "grv", "tavu", "tavue", "jtm", "jtmm",
    "bnj", "frr", "frerot", "frero", "reuf", "reufrere", "poto", "gow", "ptn", "ptnr",
    "cimer", "khey", "kheyou", "wallah", "wallahi", "oklm", "seum", "nrv", "relou",
    "chanmé", "chanme", "zbi", "wsp", "dac", "dacc", "auj", "tlm", "tt", "tjrs", "tjs",
    "pk", "pq", "qqn", "qqch", "jveux", "jve", "jvais", "chuis", "chui", "jsuis", "ct",
    "jpense", "jcrois", "biensur", "kikoo", "miskine", "askip", "carj", "nikel",
    // French profanity / insult abbreviations — keep the user's exact wording
    "clc", "ftg", "tg", "ntm", "fdp", "fdb",
    // English — internet / Discord
    "lol", "lmao", "lmfao", "rofl", "omg", "wtf", "idk", "imo", "imho", "tbh", "btw",
    "afaik", "brb", "gtg", "irl", "fyi", "asap", "ngl", "icl", "tbf", "smh", "rn", "ily",
    "gl", "hf", "afk", "dm", "pm", "noob", "pog", "poggers", "kek", "cya", "ty", "yw",
    "np", "nvm", "ikr", "omw", "wyd", "hbu", "xd",
];

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// single letters ("l", "w") would also match the "l" of "l'ami"
const SLANG_WHITELIST = [...new Set([...LEGACY_SLANG_WHITELIST, ...[...SLANG].filter(w => w.length >= 2)])];

const INTENTIONAL_TOKEN_REGEX = new RegExp(
    `\\b(?:${SLANG_WHITELIST.map(escapeRegExp).join("|")})\\b`,
    "gi"
);

function customWordsRegex(): RegExp | null {
    const words = (settings.store.customWords ?? "").split(",").map(w => w.trim()).filter(Boolean);
    return words.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
}

interface MaskResult {
    masked: string;
    map: Map<string, string>;
}

function maskProtectedTokens(text: string): MaskResult {
    const map = new Map<string, string>();
    let counter = 0;
    let masked = text;

    const mask = (match: string) => {
        const placeholder = `@@${counter++}@@`;
        map.set(placeholder, match);
        return placeholder;
    };

    for (const re of PROTECTED_REGEXES) masked = masked.replace(re, mask);
    const custom = customWordsRegex();
    if (custom) masked = masked.replace(custom, mask);
    masked = masked.replace(INTENTIONAL_TOKEN_REGEX, mask);

    return { masked, map };
}

function unmaskTokens(text: string, map: Map<string, string>): string {
    let result = text;
    for (const [placeholder, original] of map) result = result.split(placeholder).join(original);
    return result;
}

const correctionCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 100;

function cacheCorrection(key: string, value: string) {
    correctionCache.delete(key);
    correctionCache.set(key, value);
    if (correctionCache.size > MAX_CACHE_ENTRIES) {
        correctionCache.delete(correctionCache.keys().next().value!);
    }
}

// ── Safety nets ──────────────────────────────────────────────────────────────
// The response is validated word by word below. The remaining checks cover
// refusals and offensive words invented by the model.

function coreWord(w: string): string {
    return w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

const SEVERE_TERMS = new Set([
    "viol", "violeur", "violeurs", "violeuse", "violer", "viole", "pedophile", "pedocriminel",
    "pute", "putes", "salope", "salopes", "negro", "negre", "bougnoule", "youpin", "pd", "tapette",
    "nazi", "hitler", "terroriste", "suicide", "suicider", "pendre", "pendaison", "nique", "niquer",
]);

function normalizeForSeverityCheck(w: string): string {
    return coreWord(w).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function introducesHallucinatedSevereTerm(original: string, corrected: string): boolean {
    const originalWords = original.trim().split(/\s+/).map(normalizeForSeverityCheck).filter(Boolean);
    const correctedWords = corrected.trim().split(/\s+/).map(normalizeForSeverityCheck).filter(Boolean);

    return correctedWords.some(word =>
        SEVERE_TERMS.has(word) && !originalWords.some(originalWord => isCorrectionOf(originalWord, word))
    );
}

const REFUSAL_PATTERNS: RegExp[] = [
    /i['\u2019]m sorry/i,
    /i am sorry/i,
    /i cannot (help|assist|comply|do that|fulfill)/i,
    /i can['\u2019]t (help|assist|comply|do that|fulfill)/i,
    /i['\u2019]m (not able|unable) to/i,
    /i am (not able|unable) to/i,
    /as an ai( language model)?/i,
    /i won['\u2019]t (be able to |)help/i,
    /d[ée]sol[ée]e?,? je ne peux pas/i,
    /je ne peux pas (t['\u2019]|vous |)aider/i,
    /je ne suis pas en mesure/i,
    /en tant qu['\u2019]ia/i,
    /je ne peux pas (r[ée]pondre|traiter|corriger)/i,
];

function isRefusalResponse(text: string): boolean {
    return REFUSAL_PATTERNS.some(re => re.test(text));
}

// ── AI correction prompt ───────────────────────────────────────────────────────

const FRENCH_PROMPT = `Tu es un correcteur pour des messages Discord écrits en français familier (parfois mélangé d'anglais).
Corrige seulement : l'orthographe, les accents, la conjugaison, les accords (genre, nombre, participes passés), les homophones (et/est, a/à, ou/où, sa/ça, ces/ses/c'est/s'est, on/ont, son/sont, ma/m'a, ta/t'as, la/là/l'a, peu/peut/peux, ce/se, quel/qu'elle…), les élisions (si il → s'il, je en → j'en, que il → qu'il) et les apostrophes oubliées (jai → j'ai).
Règles absolues :
- Garde exactement les mêmes mots, dans le même ordre. N'ajoute aucun mot, n'en enlève aucun, ne remplace jamais un mot par un synonyme et ne reformule rien.
- Garde le registre oral : pas de « ne » ajouté (« je sais pas » reste ainsi) ; « t'es », « y'a », « c'est des » restent tels quels.
- Garde l'argot, le verlan, les abréviations (mdr, ptdr, tkt, jsp, wsh, blk, frr, stp…), les insultes et la vulgarité : ne les censure pas, ne les adoucis pas, corrige seulement leur orthographe.
- Les jetons @@0@@, @@1@@… sont des mentions, liens, emojis ou abréviations : recopie-les exactement.
- Mets une majuscule au début et une ponctuation finale (. ou ?) si elle manque ; ne change pas le reste de la ponctuation.
- Si le message est déjà correct, renvoie-le identique.
Réponds UNIQUEMENT avec le message corrigé, sans guillemets ni explication.

Exemples :
les gens qui et chaud pour venir → Les gens qui sont chauds pour venir.
merci t'est un bon → Merci t'es un bon.
@@0@@ ce que tu veu dire @@1@@ → @@0@@ ce que tu veux dire @@1@@.
il ma dit qu'il viendrais pas → Il m'a dit qu'il viendrait pas.
quesque tu fou → Qu'est-ce que tu fous ?
ta mere la grosse pute → Ta mère la grosse pute.`;

const LANGUAGE_NAMES: Record<string, string> = { en: "English", es: "Spanish", de: "German", it: "Italian", pt: "Portuguese" };

function aiPrompt(): string {
    const lang = settings.store.language ?? "fr";
    if (lang === "fr") return FRENCH_PROMPT;
    return `You correct Discord messages written in casual ${LANGUAGE_NAMES[lang] ?? "English"}. Fix only spelling, accents, conjugation, agreement and homophones. ` +
        "Keep exactly the same words in the same order: never add, remove or replace a word with a synonym, never reword. " +
        "Keep slang, abbreviations, insults and profanity as they are; only fix their spelling. Copy tokens like @@0@@ exactly. " +
        "Capitalize the first letter and add final punctuation if missing. If the message is already correct, return it unchanged. " +
        "Answer ONLY with the corrected message, without quotes or explanation.";
}

// ── AI correction (Mistral) ────────────────────────────────────────────────────

let lastWarning = 0;

function warnOnce(message: string) {
    if (Date.now() - lastWarning < 10 * 60_000) return;
    lastWarning = Date.now();
    showToast(message, Toasts.Type.FAILURE);
}

async function askModel(masked: string): Promise<string | null> {
    const key = settings.store.mistralApiKey?.trim();
    if (!key) {
        warnOnce("AutoCorrect : ajoute ta clé Mistral dans les réglages du plugin pour corriger tes messages.");
        return null;
    }
    const answer = await Native.mistralCorrect(key, aiPrompt(), masked);
    if (answer.ok) return answer.text;
    console.warn(`[AutoCorrect] Mistral unavailable (${answer.status}): ${answer.error}`);
    warnOnce(answer.status === 401 || answer.status === 403
        ? "AutoCorrect : la clé Mistral est refusée, vérifie-la dans les réglages du plugin."
        : answer.status === 429
            ? "AutoCorrect : limite Mistral atteinte, message envoyé sans correction."
            : "AutoCorrect : Mistral ne répond pas, message envoyé sans correction.");
    return null;
}

/**
 * Corrects with the AI and keeps only its word-for-word fixes. Returns the text
 * as typed when Mistral does not answer.
 */
async function correctWithAI(text: string): Promise<string> {
    if (text.trim().length < 2) return text;

    const lang = settings.store.language ?? "fr";
    const cacheKey = `${lang}\0${text}`;
    const cached = correctionCache.get(cacheKey);
    if (cached != null) return cached;

    const { masked, map } = maskProtectedTokens(text);
    const answer = await askModel(masked);
    if (answer == null) return text;

    const cleaned = answer.trim().replace(/^["«“]\s*([\s\S]*?)\s*["»”]$/, "$1");
    if (isRefusalResponse(cleaned)) {
        console.warn("[AutoCorrect] the model refused, message kept as is", { text, answer });
        return text;
    }

    // words added, removed or reworded by the model are undone here; a placeholder
    // it changed or dropped is restored as any other typed word
    const corrected = unmaskTokens(keepWordForWord(masked, cleaned), map);
    if (introducesHallucinatedSevereTerm(text, corrected)) {
        console.warn("[AutoCorrect] Rejected: correction introduced a sensitive term absent from the original", { text, corrected });
        return text;
    }

    cacheCorrection(cacheKey, corrected);
    return corrected;
}

// ── Chat Bar Button ────────────────────────────────────────────────────────────

function AutoCorrectIcon({ enabled }: { enabled: boolean; }) {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path
                fill="currentColor"
                d="M8.87 2.31A.5.5 0 0 1 9.34 2h10.92c.36 0 .6.36.47.69l-.6 1.5a.5.5 0 0 1-.47.31h-4.28l-4.17 15h4.05c.36 0 .6.36.47.69l-.6 1.5a.5.5 0 0 1-.47.31H3.74a.5.5 0 0 1-.47-.69l.6-1.5a.5.5 0 0 1 .47-.31h4.28l4.17-15H8.74a.5.5 0 0 1-.47-.69l.6-1.5Z"
                opacity={enabled ? 1 : 0.35}
            />
            {!enabled && (
                <path
                    fill="var(--status-danger)"
                    d="M21.178 1.707 22.592 3.12 4.12 21.593l-1.414-1.415L21.178 1.707Z"
                />
            )}
        </svg>
    );
}

const AutoCorrectChatBarButton: ChatBarButtonFactory = ({ type }) => {
    const [enabled, setEnabled] = React.useState(settings.store.isActive);
    const validChat = ["normal", "sidebar"].some(x => type.analyticsName === x);
    if (!validChat) return null;

    const toggle = async () => {
        settings.store.isActive = !settings.store.isActive;

        setEnabled(settings.store.isActive);
    };

    const tooltip = enabled
        ? "AutoCorrect: enabled — click to disable"
        : "AutoCorrect: disabled — click to enable";

    return (
        <ChatBarButton
            tooltip={tooltip}
            onClick={toggle}
            onContextMenu={e => {
                e.preventDefault();
                openPluginModal(plugins.AutoCorrect ?? plugins.autoCorrect);
            }}
        >
            <AutoCorrectIcon enabled={enabled} />
        </ChatBarButton>
    );
};

// ── Plugin ─────────────────────────────────────────────────────────────────────

export default definePlugin({
    name: "AutoCorrect",
    enabledByDefault: true,
    description: "Corrects spelling, conjugation, agreements and homophones with Mistral before sending or editing. Any word the AI adds, removes or rewords is undone. Needs a free Mistral API key",
    authors: [{ name: "Zenkord", id: 0n }],
    settings,

    chatBarButton: {
        icon: () => <AutoCorrectIcon enabled={settings.store.isActive} />,
        render: AutoCorrectChatBarButton,
    },

    onBeforeMessageSend(_channelId: string, message: { content: string; }) {
        return correctBeforeSending(message, false);
    },

    onBeforeMessageEdit(_channelId: string, _messageId: string, message: { content: string; }) {
        return correctBeforeSending(message, true);
    },
});

/**
 * Discord waits for this before sending (or saving an edit): the preview is
 * shown while the message is still in the text box, so replies, attachments
 * and the other plugins' changes are kept whatever the choice.
 */
async function correctBeforeSending(message: { content: string; }, isEdit: boolean): Promise<void | { cancel: boolean; }> {
    if (!settings.store.isActive) return;
    const original = message.content;
    if (!original || original.trim().length < 2) return;
    // bot commands ("!play", ".help", "-skip"…) are sent untouched
    if (/^[!./$+%=;?-]\S/.test(original.trimStart())) return;

    const corrected = await correctWithAI(original);
    if (!corrected || corrected === original) return;

    if (!settings.store.preview) {
        message.content = corrected;
        return;
    }
    const choice = await askToConfirm(original, corrected, isEdit);
    if (choice === "cancel") return { cancel: true };
    if (choice === "corrected") message.content = corrected;
}
