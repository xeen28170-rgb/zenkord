/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { definePluginSettings } from "@api/Settings";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { GuildMemberStore, React, SelectedGuildStore, showToast, Toasts, UserStore } from "@webpack/common";

import plugins from "~plugins";

import { groqChat, hasAnyAIKey } from "../zenkordAI/groqManager";
import { SLANG } from "./engine";
import { askToConfirm } from "./preview";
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
        description: "Main language (French and English are corrected offline and can be mixed in one message)",
        options: [
            { label: "French", value: "fr", default: true },
            { label: "English", value: "en" },
            { label: "Spanish", value: "es" },
            { label: "German", value: "de" },
            { label: "Italian", value: "it" },
            { label: "Portuguese", value: "pt" },
        ],
    },
    punctuation: {
        type: OptionType.BOOLEAN,
        description: "Fix punctuation: capital letters, question marks, commas and spacing",
        default: true,
    },
    finalPeriod: {
        type: OptionType.BOOLEAN,
        description: "End statements of 3 words or more with a period",
        default: true,
    },
    frenchSpacing: {
        type: OptionType.BOOLEAN,
        description: "French typography: a space before ? ! : ;",
        default: true,
    },
    grammar: {
        type: OptionType.SELECT,
        description: "Grammar check, word for word: Grammalecte for French (et/est, a/à, m'a/ma, conjugation, agreements…, 7 MB) then LanguageTool",
        options: [
            { label: "On this computer: unlimited, private (downloads ≈ 300 MB once, uses ≈ 500 MB of RAM)", value: "local", default: true },
            { label: "Online (api.languagetool.org): no download, 20 messages per minute, messages are sent there", value: "online" },
            { label: "Off: spelling only", value: "off" },
        ],
        onChange(value: string) {
            if (value === "local") void Native?.startLocalServer?.(settings.store.language ?? "fr");
        },
    },
    preview: {
        type: OptionType.BOOLEAN,
        description: "Show the correction before sending or editing (Enter sends it, Escape goes back to the message). Off: corrected and sent right away",
        default: false,
    },
    mistralApiKey: {
        type: OptionType.STRING,
        description: "Free Mistral API key (console.mistral.ai, \"Experiment\" plan): the AI corrects each message, the plugin keeps it word for word. Empty: local correction only",
        default: "",
    },
    groqFallback: {
        type: OptionType.BOOLEAN,
        description: "When Mistral does not answer, send the message to Groq (open-source GPT-OSS model) before the local correction. Your text leaves this computer",
        default: false,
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

/** `withSlang`: also hide abbreviations (the AI model must not see them) */
function maskProtectedTokens(text: string, withSlang = true): MaskResult {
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
    if (withSlang) masked = masked.replace(INTENTIONAL_TOKEN_REGEX, mask);

    return { masked, map };
}

function unmaskTokens(text: string, map: Map<string, string>): string {
    let result = text;
    for (const [placeholder, original] of map) result = result.split(placeholder).join(original);
    return result;
}

function hasAllPlaceholdersExactlyOnce(text: string, map: Map<string, string>): boolean {
    for (const placeholder of map.keys()) {
        if (text.split(placeholder).length !== 2) return false;
    }
    return true;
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

// ── Offline correction (engine.ts, run by native.ts) ───────────────────────────

let namesCache: { at: number; names: Set<string>; } | null = null;

/** usernames and nicknames: never "fixed" into a dictionary word */
function knownNames(): Set<string> {
    if (namesCache && Date.now() - namesCache.at < 60_000) return namesCache.names;
    const names = new Set<string>();
    const add = (s?: string | null) => {
        for (const w of s?.toLowerCase().match(/\p{L}+/gu) ?? []) if (w.length >= 3) names.add(w);
    };
    try {
        for (const user of Object.values(UserStore.getUsers())) {
            add(user.username);
            add(user.globalName);
        }
    } catch { }
    try {
        const guildId = SelectedGuildStore.getGuildId();
        if (guildId) for (const member of GuildMemberStore.getMembers(guildId)) add(member.nick);
    } catch { }
    namesCache = { at: Date.now(), names };
    return names;
}

async function correctLocally(text: string): Promise<string> {
    if (!Native?.correct) return text;
    const { masked, map } = maskProtectedTokens(text, false);
    const names = knownNames();
    const protectedWords = [...new Set(masked.toLowerCase().match(/\p{L}+/gu) ?? [])].filter(w => names.has(w));

    try {
        const corrected = await Native.correct(masked, {
            language: settings.store.language ?? "fr",
            punctuation: settings.store.punctuation,
            finalPeriod: settings.store.finalPeriod,
            frenchSpacing: settings.store.frenchSpacing,
            protectedWords,
        });
        if (!corrected || !hasAllPlaceholdersExactlyOnce(corrected, map)) return text;
        return unmaskTokens(corrected, map);
    } catch (e) {
        console.warn("[AutoCorrect] Offline correction error:", e);
        return text;
    }
}

// ── Grammar pass (LanguageTool, run by native.ts) ──────────────────────────────

/** mentions, links, slang, custom words and nicknames: LanguageTool must not touch them */
function protectedRanges(text: string): Array<[number, number]> {
    const custom = customWordsRegex();
    const regexes = [...PROTECTED_REGEXES, INTENTIONAL_TOKEN_REGEX, ...(custom ? [custom] : [])];
    const ranges = regexes.flatMap(re => [...text.matchAll(re)].map((m): [number, number] => [m.index, m.index + m[0].length]));
    const names = knownNames();
    for (const m of text.matchAll(/\p{L}+/gu)) {
        if (names.has(m[0].toLowerCase())) ranges.push([m.index, m.index + m[0].length]);
    }
    return ranges;
}

let lastStatusToast = 0;

/** Tells once in a while why grammar is skipped while the local server gets ready. */
async function notifyLocalServerNotReady() {
    if (Date.now() - lastStatusToast < 60_000) return;
    const status = await Native.getLocalServerStatus();
    if (status.state === "ready") return;
    lastStatusToast = Date.now();
    const message = status.state === "error"
        ? `AutoCorrect : LanguageTool n'a pas pu démarrer (${status.error}). Seule l'orthographe est corrigée.`
        : status.state === "downloading" || status.state === "extracting"
            ? `AutoCorrect : installation de LanguageTool (${status.percent} %). Seule l'orthographe est corrigée en attendant.`
            : "AutoCorrect : LanguageTool démarre. Seule l'orthographe est corrigée en attendant.";
    showToast(message, Toasts.Type.MESSAGE);
    if (status.state !== "starting") void Native.startLocalServer(settings.store.language ?? "fr");
}

/**
 * French only: chat homophones ("qui et chaud", "t'est", "on ses vu") and
 * Grammalecte (et/est, a/à, m'a/ma, peu/peut, conjugation, participles,
 * agreement), run on this computer in a few milliseconds.
 */
async function correctFrench(text: string): Promise<string> {
    if ((settings.store.language ?? "fr") !== "fr" || settings.store.grammar === "off" || !Native?.correctFrenchGrammar) return text;
    try {
        return await Native.correctFrenchGrammar(text, protectedRanges(text));
    } catch (e) {
        console.warn("[AutoCorrect] Grammalecte failed, message kept as is:", e);
        return text;
    }
}

async function correctGrammar(text: string): Promise<string> {
    const mode = settings.store.grammar ?? "local";
    if (mode === "off" || !Native?.checkGrammar) return text;
    try {
        if (mode === "local") {
            const status = await Native.getLocalServerStatus();
            if (status.state !== "ready") {
                void notifyLocalServerNotReady();
                return text;
            }
        }
        // a fix can reveal the next one ("jai oublier" → "j'ai oublier" → "j'ai oublié"):
        // a second pass on this computer, where checks are free
        let result = text;
        for (let pass = 0; pass < (mode === "local" ? 2 : 1); pass++) {
            const fixes = await Native.checkGrammar(result, settings.store.language ?? "fr", mode as "local" | "online", protectedRanges(result));
            if (!fixes.length) break;
            let limit = result.length;
            // from the end so the earlier offsets stay valid; overlapping fixes are skipped
            for (const { offset, length, replacement } of fixes.sort((a, b) => b.offset - a.offset)) {
                const end = offset + length;
                if (end > limit) continue;
                result = result.slice(0, offset) + replacement + result.slice(end);
                limit = offset;
            }
        }
        return result;
    } catch (e) {
        console.warn("[AutoCorrect] LanguageTool unavailable, message kept as is:", e);
        return text;
    }
}

// ── AI correction (Mistral, then Groq) ─────────────────────────────────────────

let lastKeyWarning = 0;

/** The model's corrected text, or null when no model answered. */
async function askModel(masked: string): Promise<string | null> {
    const system = aiPrompt();
    const key = settings.store.mistralApiKey?.trim();
    if (key && Native?.mistralCorrect) {
        const answer = await Native.mistralCorrect(key, system, masked);
        if (answer.ok) return answer.text;
        console.warn(`[AutoCorrect] Mistral unavailable (${answer.status}): ${answer.error}`);
        if ((answer.status === 401 || answer.status === 403) && Date.now() - lastKeyWarning > 10 * 60_000) {
            lastKeyWarning = Date.now();
            showToast("AutoCorrect : la clé Mistral est refusée, vérifie-la dans les réglages du plugin.", Toasts.Type.FAILURE);
        }
    }
    if (settings.store.groqFallback && await hasAnyAIKey()) {
        try {
            const text = await groqChat({
                messages: [
                    { role: "system", content: system },
                    { role: "user", content: masked },
                ],
                temperature: 0,
                // GPT-OSS reasons before answering: leave room for both
                maxTokens: Math.min(4096, Math.max(768, Math.ceil(masked.length * 1.5))),
                reasoningEffort: "low",
                forceModel: "openai/gpt-oss-120b",
            });
            if (text?.trim()) return text;
        } catch (e: any) {
            console.warn("[AutoCorrect] Groq unavailable:", e?.message ?? e);
        }
    }
    return null;
}

/**
 * Corrects with the AI and keeps only its word-for-word fixes. Returns null when
 * no model is available, so the local correction runs instead.
 */
async function correctWithAI(text: string): Promise<string | null> {
    if (text.trim().length < 2) return text;

    const lang = settings.store.language ?? "fr";
    const cacheKey = `${lang}\0${text}`;
    const cached = correctionCache.get(cacheKey);
    if (cached != null) return cached;

    const { masked, map } = maskProtectedTokens(text);
    const answer = await askModel(masked);
    if (answer == null) return null;

    const cleaned = answer.trim().replace(/^["«“]\s*([\s\S]*?)\s*["»”]$/, "$1");
    if (isRefusalResponse(cleaned)) {
        console.warn("[AutoCorrect] the model refused, local correction used", { text, answer });
        return null;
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
    description: "Corrects spelling, conjugation, agreements and homophones word for word before sending or editing. With a free Mistral key the AI corrects and the plugin undoes any added, removed or reworded word; otherwise Grammalecte and LanguageTool run on this computer. Slang and insults are kept and spelled right.",
    authors: [{ name: "Zenkord", id: 0n }],
    settings,

    start() {
        // downloads the dictionaries once (≈ 9 MB), then loads them from the cache
        Native?.warmup?.();
        if ((settings.store.grammar ?? "local") === "off") return;
        if ((settings.store.language ?? "fr") === "fr") void Native?.startGrammalecte?.();
        if (settings.store.grammar === "local" || settings.store.grammar == null) void Native?.startLocalServer?.(settings.store.language ?? "fr");
    },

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

    // the AI first; the local correction when no model answers
    let corrected = await correctWithAI(original);
    if (corrected == null) {
        corrected = await correctLocally(original);
        corrected = await correctFrench(corrected);
        corrected = await correctGrammar(corrected);
    }
    if (!corrected || corrected === original) return;

    if (!settings.store.preview) {
        message.content = corrected;
        return;
    }
    const choice = await askToConfirm(original, corrected, isEdit);
    if (choice === "cancel") return { cancel: true };
    if (choice === "corrected") message.content = corrected;
}
