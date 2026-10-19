/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChildProcess, spawn } from "child_process";
import { app } from "electron";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

import { buildLexicon, correctMessage, CorrectOptions, Lexicon } from "./engine";

// Word lists, downloaded once and cached in Discord's user data folder.
// - an-array-of-*-words (MIT): every inflected form of the language
// - FrequencyWords by Hermit Dave (OpenSubtitles 2018, CC BY-SA 4.0): spoken
//   frequency, so slang and insults are known and suggestions are realistic
const SOURCES = {
    frWords: "https://cdn.jsdelivr.net/npm/an-array-of-french-words@2.0.0/index.json",
    enWords: "https://cdn.jsdelivr.net/npm/an-array-of-english-words@2.0.0/index.json",
    frFreq: "https://cdn.jsdelivr.net/gh/hermitdave/FrequencyWords@525f9b560de45753a5ea01069454e72e9aa541c6/content/2018/fr/fr_50k.txt",
    enFreq: "https://cdn.jsdelivr.net/gh/hermitdave/FrequencyWords@525f9b560de45753a5ea01069454e72e9aa541c6/content/2018/en/en_50k.txt",
} as const;

type SourceName = keyof typeof SOURCES;

let lexicon: Lexicon | null = null;
let loading: Promise<void> | null = null;
let lastError: string | null = null;

function cacheDir(): string {
    const dir = join(app.getPath("userData"), "ZenkordAutoCorrect");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
}

async function fetchSource(name: SourceName): Promise<string> {
    // bump the suffix when a source URL changes
    const file = join(cacheDir(), `${name}.v1`);
    if (existsSync(file)) return readFileSync(file, "utf8");

    const res = await fetch(SOURCES[name], { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const text = await res.text();
    if (text.length < 100_000) throw new Error(`${name}: file too small`);
    if (name.endsWith("Words")) JSON.parse(text); // reject a truncated download

    writeFileSync(file + ".tmp", text);
    renameSync(file + ".tmp", file);
    return text;
}

function load(): Promise<void> {
    if (lexicon) return Promise.resolve();
    loading ??= (async () => {
        try {
            const [frWords, enWords, frFreq, enFreq] = await Promise.all(
                (Object.keys(SOURCES) as SourceName[]).map(fetchSource)
            );
            lexicon = buildLexicon({ frWords: JSON.parse(frWords), enWords: JSON.parse(enWords), frFreq, enFreq });
            lastError = null;
        } catch (e) {
            lastError = String(e);
            console.warn("[AutoCorrect] dictionaries unavailable:", e);
        } finally {
            loading = null;
        }
    })();
    return loading;
}

/**
 * Starts downloading/loading the dictionaries in the background. Parsing them
 * takes about a second on the main process, so it waits for Discord to finish
 * starting up first (a message sent before then triggers the load itself).
 */
export function warmup(_: unknown): void {
    setTimeout(load, 15_000);
}

export function getStatus(_: unknown): { ready: boolean; loading: boolean; error: string | null; } {
    return { ready: lexicon !== null, loading: loading !== null, error: lastError };
}

// ── LanguageTool server on this computer ───────────────────────────────────────
// LanguageTool (LGPL) and a portable Java runtime (Eclipse Temurin) are
// downloaded once (≈ 300 MB) into Discord's user data folder, then started in
// the background on localhost: no quota, no account, messages never leave the PC.

const LT_VERSION = "6.6";
const LT_DOWNLOAD = `https://languagetool.org/download/LanguageTool-${LT_VERSION}.zip`;
const LT_PORT = 18081;
const LT_LOCAL_URL = `http://127.0.0.1:${LT_PORT}/v2`;
// Rebuilding the rule pipeline costs ~2 s per request without caching. Prewarming
// would build it for every language and run out of memory, so it stays off.
const LT_SERVER_CONFIG = [
    "cacheSize=1000",
    "pipelineCaching=true",
    "pipelinePrewarming=false",
    "maxPipelinePoolSize=20",
    "pipelineExpireTimeInSeconds=86400",
].join("\n");

type LocalState = "idle" | "downloading" | "extracting" | "starting" | "ready" | "error";

let localState: LocalState = "idle";
let localPercent = 0;
let localError: string | null = null;
let localStarting: Promise<void> | null = null;
let serverProcess: ChildProcess | null = null;

app.on("will-quit", () => serverProcess?.kill());

function jreDownloadUrl(): string {
    const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
    const arch = process.arch === "arm64" ? "aarch64" : "x64";
    return `https://api.adoptium.net/v3/binary/latest/21/ga/${os}/${arch}/jre/hotspot/normal/eclipse`;
}

function ltRoot(): string {
    return join(cacheDir(), "languagetool");
}

async function download(url: string, file: string, from: number, to: number): Promise<void> {
    const res = await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status}): ${url}`);
    const total = Number(res.headers.get("content-length")) || 0;
    let received = 0;
    const body = Readable.fromWeb(res.body as any);
    body.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (total) localPercent = Math.floor(from + (to - from) * received / total);
    });
    await pipeline(body, createWriteStream(file + ".part"));
    renameSync(file + ".part", file);
}

function run(command: string, args: string[], cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, windowsHide: true, stdio: "ignore" });
        child.on("error", reject);
        child.on("exit", code => code === 0 ? resolve() : reject(new Error(`${command} exited with code ${code}`)));
    });
}

function extract(archive: string, dest: string): Promise<void> {
    mkdirSync(dest, { recursive: true });
    if (process.platform === "win32") {
        // the tar.exe shipped with Windows 10+ (bsdtar) reads zip files
        return run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", archive], dest);
    }
    if (archive.endsWith(".zip") && process.platform === "linux") return run("unzip", ["-q", "-o", archive], dest);
    return run("tar", ["-xf", archive], dest);
}

function findFile(dir: string, matches: (path: string) => boolean, depth = 5): string | null {
    if (depth < 0 || !existsSync(dir)) return null;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            const found = findFile(path, matches, depth - 1);
            if (found) return found;
        } else if (matches(path)) return path;
    }
    return null;
}

const isJava = (p: string) => /[\\/]bin[\\/]java(?:\.exe)?$/.test(p);
const isServerJar = (p: string) => /[\\/]languagetool-server\.jar$/.test(p);

/** Downloads LanguageTool and Java the first time; returns their paths. */
async function ensureInstalled(): Promise<{ java: string; jar: string; }> {
    const root = ltRoot();
    const marker = join(root, `ready-${LT_VERSION}`);
    const javaDir = join(root, "java");
    const ltDir = join(root, "lt");

    if (!existsSync(marker)) {
        rmSync(root, { recursive: true, force: true });
        mkdirSync(root, { recursive: true });

        localState = "downloading";
        const jreArchive = join(root, process.platform === "win32" ? "jre.zip" : "jre.tar.gz");
        const ltArchive = join(root, "languagetool.zip");
        await download(jreDownloadUrl(), jreArchive, 0, 15);
        await download(LT_DOWNLOAD, ltArchive, 15, 90);

        localState = "extracting";
        await extract(jreArchive, javaDir);
        localPercent = 93;
        await extract(ltArchive, ltDir);
        rmSync(jreArchive, { force: true });
        rmSync(ltArchive, { force: true });
        writeFileSync(join(root, "server.properties"), LT_SERVER_CONFIG);
        writeFileSync(marker, new Date().toISOString());
    }

    const java = findFile(javaDir, isJava);
    const jar = findFile(ltDir, isServerJar);
    if (!java || !jar) {
        rmSync(marker, { force: true });
        throw new Error("LanguageTool install is incomplete, it will be downloaded again");
    }
    return { java, jar };
}

async function serverResponds(): Promise<boolean> {
    try {
        const res = await fetch(`${LT_LOCAL_URL}/languages`, { signal: AbortSignal.timeout(1500) });
        return res.ok && Array.isArray(await res.json());
    } catch {
        return false;
    }
}

async function startServer(language: string): Promise<void> {
    // another Discord window (MultiInstance) may already run it
    if (!await serverResponds()) {
        const { java, jar } = await ensureInstalled();
        localState = "starting";
        localPercent = 96;
        serverProcess = spawn(java, [
            "-Xmx768m",
            "-cp", jar,
            "org.languagetool.server.HTTPServer",
            "--port", String(LT_PORT),
            "--config", join(ltRoot(), "server.properties"),
        ], { cwd: dirname(jar), windowsHide: true, stdio: "ignore" });
        serverProcess.on("exit", () => {
            serverProcess = null;
            if (localState === "ready") localState = "idle";
        });

        const deadline = Date.now() + 60_000;
        while (!await serverResponds()) {
            if (Date.now() > deadline || !serverProcess) throw new Error("the LanguageTool server did not start");
            await new Promise(r => setTimeout(r, 500));
        }
    }
    // the first check of a language loads its rules (~15 s): do it now, not on a message
    await queryLanguageTool("local", "Ceci est un test.", language).catch(() => { });
    localState = "ready";
    localPercent = 100;
}

/** Starts (and installs the first time) the local LanguageTool server. */
export function startLocalServer(_: unknown, language: string): Promise<void> {
    if (localState === "ready") return Promise.resolve();
    localStarting ??= startServer(language)
        .then(() => { localError = null; })
        .catch(e => {
            localState = "error";
            localError = String(e?.message ?? e);
            console.warn("[AutoCorrect] local LanguageTool unavailable:", e);
        })
        .finally(() => { localStarting = null; });
    return localStarting;
}

export function getLocalServerStatus(_: unknown): { state: LocalState; percent: number; error: string | null; } {
    return { state: localState, percent: localPercent, error: localError };
}

// ── Grammar pass ───────────────────────────────────────────────────────────────

const LANGUAGE_TOOL_ONLINE_URL = "https://api.languagetool.org/v2";
const LANGUAGE_TOOL_TIMEOUT_MS = 5000;
const LANGUAGE_TOOL_CODES: Record<string, string> = { en: "en-US", de: "de-DE", pt: "pt-PT" };
// Case, spacing and punctuation are handled by the offline engine and its settings.
// The chat register is kept: no added "ne" ("j'ai pas" stays), no "t'es" → "tu es",
// no "c'est des" → "ce sont des", no forced subjunctive.
const DISABLED_CATEGORIES = "CASING,TYPOGRAPHY,CAT_TYPOGRAPHIE,STYLE,REDUNDANCY,PONCTUATION_VIRGULE,PUNCTUATION,CAT_TOURS_CRITIQUES";
const DISABLED_RULES = "FRENCH_WHITESPACE,UPPERCASE_SENTENCE_START,WHITESPACE_RULE,P_V_PAS,IL_Y_A,SUBJ_SUBOR";
// Dictionary spell checkers flag slang, nicknames and the other language of a
// mixed message: spelling is left to the offline engine. Grammalecte rules chain
// on neighbouring errors ("sa allait" → "allée").
const SKIPPED_RULE = /^(?:FR_SPELLING_RULE|MORFOLOGIK_RULE_|HUNSPELL_|grammalecte_)|_SPELLER_RULE$/;
const MAX_CANDIDATES = 5;

export type GrammarMode = "local" | "online";

interface LanguageToolMatch {
    offset: number;
    length: number;
    replacements: Array<{ value: string; }>;
    rule: { id: string; };
}

async function queryLanguageTool(mode: GrammarMode, text: string, language: string): Promise<LanguageToolMatch[]> {
    const body = new URLSearchParams({
        text,
        language: LANGUAGE_TOOL_CODES[language] ?? language,
        disabledCategories: DISABLED_CATEGORIES,
        disabledRules: DISABLED_RULES,
    });
    const base = mode === "local" ? LT_LOCAL_URL : LANGUAGE_TOOL_ONLINE_URL;
    const timeout = mode === "local" ? 20_000 : LANGUAGE_TOOL_TIMEOUT_MS;
    const res = await fetch(`${base}/check`, { method: "POST", body, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`LanguageTool answered HTTP ${res.status}`);
    const { matches } = await res.json() as { matches: LanguageToolMatch[]; };
    return matches.filter(m => !SKIPPED_RULE.test(m.rule.id));
}

function plain(s: string): string {
    return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function levenshtein(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const above = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return row[b.length];
}

const words = (s: string) => s.split(/[\s']+/).filter(Boolean);
const NEGATION = /(?:^|\s)(?:ne|n')/i;

/** Word for word only: a fix may correct the words it covers, never reword them. */
function isWordForWord(original: string, replacement: string): boolean {
    if (!replacement || replacement === original) return false;
    if (Math.abs(words(original).length - words(replacement).length) > 1) return false;
    if (NEGATION.test(replacement) && !NEGATION.test(original)) return false;
    return levenshtein(plain(original), plain(replacement)) <= Math.max(2, Math.ceil(original.length * 0.5));
}

export interface GrammarFix {
    offset: number;
    length: number;
    replacement: string;
}

/**
 * Picks the right suggestion when there are several: "les filles sont aller"
 * gets "allé / allés / allée / allées" and "des connard" gets "du connard" first.
 * Prefer the ones that keep the first word typed (the subject or determiner),
 * then the closest spelling, and keep the first one LanguageTool accepts once
 * put back into the sentence.
 */
async function pickReplacement(mode: GrammarMode, text: string, language: string, match: LanguageToolMatch): Promise<string | null> {
    const original = text.slice(match.offset, match.offset + match.length);
    const firstWord = plain(words(original)[0] ?? "");
    const candidates = match.replacements
        .slice(0, MAX_CANDIDATES)
        .map(r => r.value)
        .filter(r => isWordForWord(original, r))
        .map((value, rank) => ({ value, rank, keepsFirst: plain(words(value)[0] ?? "") === firstWord, distance: levenshtein(plain(original), plain(value)) }))
        .sort((a, b) => Number(b.keepsFirst) - Number(a.keepsFirst) || a.distance - b.distance || a.rank - b.rank);

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0].value;
    // the public server allows 20 requests per minute: no checking round there
    if (mode === "online") return null;

    // One after the other: parallel checks make the server build extra rule
    // pipelines (~2 s each), and the best candidate usually passes first.
    for (const { value } of candidates) {
        const candidateText = text.slice(0, match.offset) + value + text.slice(match.offset + match.length);
        const end = match.offset + value.length;
        try {
            const again = await queryLanguageTool(mode, candidateText, language);
            // another rule may still flag the spot ("ces mecs la" → "mecs-là"): only
            // the same rule complaining again means the candidate is wrong
            if (!again.some(m => m.rule.id === match.rule.id && m.offset < end && match.offset < m.offset + m.length)) return value;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Grammar fixes for `text` (agreement, conjugation, a/à, ces/c'est, elision…),
 * never touching the protected ranges (mentions, links, slang, nicknames).
 */
export async function checkGrammar(_: unknown, text: string, language: string, mode: GrammarMode, protectedRanges: Array<[number, number]>): Promise<GrammarFix[]> {
    if (mode === "local" && localState !== "ready") return [];
    const matches = (await queryLanguageTool(mode, text, language))
        .filter(m => !protectedRanges.some(([start, stop]) => m.offset < stop && start < m.offset + m.length));

    const fixes: GrammarFix[] = [];
    for (const m of matches) {
        const replacement = await pickReplacement(mode, text, language, m);
        if (replacement != null) fixes.push({ offset: m.offset, length: m.length, replacement });
    }
    return fixes;
}

export async function correct(_: unknown, text: string, opts: CorrectOptions): Promise<string> {
    if (!lexicon) {
        // First message after start-up: wait a little for the dictionaries,
        // otherwise fall back to the rules that need none (punctuation, case).
        await Promise.race([load(), new Promise(r => setTimeout(r, 2500))]);
    }
    try {
        return correctMessage(text, lexicon, opts);
    } catch (e) {
        console.error("[AutoCorrect] correction failed:", e);
        return text;
    }
}
