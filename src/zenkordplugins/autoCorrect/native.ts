/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChildProcess, spawn } from "child_process";
import { createHash } from "crypto";
import { app } from "electron";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join, sep } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { createContext, runInContext } from "vm";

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
// OU_PAS rewrites "tu viens ou pas" into "ou non"
const DISABLED_RULES = "FRENCH_WHITESPACE,UPPERCASE_SENTENCE_START,WHITESPACE_RULE,P_V_PAS,IL_Y_A,SUBJ_SUBOR,OU_PAS";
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
const spaced = (s: string) => s.split(/\s+/).filter(Boolean);
const NEGATION = /(?:^|\s)(?:ne|n')/i;

/** Word for word only: a fix may correct the words it covers, never reword them. */
function isWordForWord(original: string, replacement: string): boolean {
    if (!replacement || replacement === original) return false;
    // never an added word ("ça est" → "ça y est"); one less only when two words
    // are joined ("que il" → "qu'il", "mec la" → "mec-là"), never dropped
    const before = spaced(original).length;
    const after = spaced(replacement).length;
    if (after > before || before - after > 1) return false;
    if (after < before && !/['’-]/.test(replacement)) return false;
    if (NEGATION.test(replacement) && !NEGATION.test(original)) return false;
    // short verbs need room: "est" → "sont", "a" → "ont"
    return levenshtein(plain(original), plain(replacement)) <= Math.max(3, Math.ceil(original.length * 0.5));
}

/** "elle s'est fait mal", "il s'est fait avoir": both checkers wrongly agree this "fait" */
function isInvariableFait(flagged: string, after: string): boolean {
    const next = /^\s*(\p{L}+)/u.exec(after)?.[1] ?? "";
    return flagged.trim().toLowerCase() === "fait" && /^(?:mal|\p{L}+(?:er|ir|re|oir))$/iu.test(next);
}

/** Chat forms the checkers wrongly flag ("t'es un bon" is not "t'est"). */
const KEEP_AS_TYPED = /(?<![\p{L}'’])t['’]es(?![\p{L}'’])/giu;

function keptRanges(text: string): Array<[number, number]> {
    return [...text.matchAll(KEEP_AS_TYPED)].map((m): [number, number] => [m.index, m.index + m[0].length]);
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
        .filter(m => ![...protectedRanges, ...keptRanges(text)].some(([start, stop]) => m.offset < stop && start < m.offset + m.length))
        .filter(m => !isInvariableFait(text.slice(m.offset, m.offset + m.length), text.slice(m.offset + m.length)));

    const fixes: GrammarFix[] = [];
    for (const m of matches) {
        const replacement = await pickReplacement(mode, text, language, m);
        if (replacement != null) fixes.push({ offset: m.offset, length: m.length, replacement });
    }
    return fixes;
}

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
            signal: AbortSignal.timeout(8000),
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

// ── Grammalecte (French grammar, in this process) ──────────────────────────────
// Grammalecte (GPL 3, grammalecte.net) is the reference French grammar checker:
// et/est, a/à, ces/c'est, m'a/ma, peu/peut, conjugation, past participles,
// agreement… Its JavaScript engine ships in the Firefox add-on, which is
// downloaded once (7 MB, checksum verified) and run in a sandbox that mimics the
// add-on's worker: a check takes a few milliseconds.

const GL_URL = "https://addons.mozilla.org/firefox/downloads/file/4643560/grammalecte_fr-2.3.0.xpi";
const GL_SHA256 = "443030004dbf62ecd5fc42f7b96872b96c9e3765f1cba4704a2a4170bb945256";
const GL_FILES = [
    "graphspell/helpers.js", "graphspell/str_transform.js", "graphspell/char_player.js", "graphspell/lexgraph_fr.js",
    "graphspell/ibdawg.js", "graphspell/spellchecker.js", "text.js", "graphspell/tokenizer.js", "fr/conj.js",
    "fr/mfsp.js", "fr/phonet.js", "fr/thesaurus.js", "fr/cregex.js", "fr/gc_options.js", "fr/gc_functions.js",
    "fr/gc_rules.js", "fr/gc_rules_graph.js", "fr/gc_engine.js",
];
// confusions, phrases, agreement, infinitive, conjugation, past participle,
// imperative, questions, verb mood, elision, hyphens. Left out: typography,
// punctuation and case (offline engine), style, pleonasms and "ne" in negations.
const GL_KEPT_TYPES = new Set(["conf", "loc", "gn", "infi", "conj", "ppas", "imp", "inte", "vmode", "eleu", "tu"]);
const GL_MAX_FIXES = 12;

interface GrammalecteError {
    nStart: number;
    nEnd: number;
    sRuleId: string;
    sType: string;
    aSuggestions?: string[];
}

let grammalecte: { parse(text: string): GrammalecteError[]; } | null = null;
let grammalecteLoading: Promise<void> | null = null;

async function installGrammalecte(): Promise<string> {
    const dir = join(cacheDir(), "grammalecte-2.3.0");
    const engine = join(dir, "grammalecte", "fr", "gc_engine.js");
    if (existsSync(engine)) return join(dir, "grammalecte");

    const res = await fetch(GL_URL, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Grammalecte download failed (HTTP ${res.status})`);
    const data = Buffer.from(await res.arrayBuffer());
    if (createHash("sha256").update(data).digest("hex") !== GL_SHA256) throw new Error("Grammalecte download is corrupted");

    const archive = join(cacheDir(), "grammalecte.xpi");
    writeFileSync(archive, data);
    rmSync(dir, { recursive: true, force: true });
    try {
        await extract(archive, dir);
    } finally {
        rmSync(archive, { force: true });
    }
    if (!existsSync(engine)) throw new Error("Grammalecte archive is incomplete");
    return join(dir, "grammalecte");
}

function loadGrammalecte(): Promise<void> {
    if (grammalecte) return Promise.resolve();
    grammalecteLoading ??= (async () => {
        try {
            const root = await installGrammalecte();
            const resource = (p: string) => join(root, "..", p);
            // the add-on reads its data with a synchronous XMLHttpRequest in a worker
            class FileRequest {
                url = "";
                responseText = "";
                open(_method: string, url: string) { this.url = url; }
                overrideMimeType() { }
                send() { this.responseText = readFileSync(this.url, "utf8"); }
            }
            const sandbox: Record<string, unknown> = {
                console: { ...console, log() { } },
                XMLHttpRequest: FileRequest,
                browser: { runtime: { getURL: resource } },
            };
            sandbox.self = sandbox;
            createContext(sandbox);
            for (const file of GL_FILES) runInContext(readFileSync(join(root, file), "utf8"), sandbox, { filename: file });
            const dictionaries = join(root, "graphspell", "_dictionaries").split(sep).join("/");
            runInContext(`gc_engine.load("Server", "aHSL", ${JSON.stringify(dictionaries)});`, sandbox);
            const parse = runInContext("(text) => Array.from(gc_engine.parse(text, 'FR', false, null, false))", sandbox);
            grammalecte = { parse };
        } catch (e) {
            console.warn("[AutoCorrect] Grammalecte unavailable:", e);
        } finally {
            grammalecteLoading = null;
        }
    })();
    return grammalecteLoading;
}

export function startGrammalecte(_: unknown): Promise<void> {
    return loadGrammalecte();
}

const glErrors = (text: string) => grammalecte!.parse(text).filter(e => GL_KEPT_TYPES.has(e.sType));
// Grammalecte suggests typographic apostrophes; chat uses the straight one
const straight = (s: string) => s.replace(/[’ʼ]/g, "'");

// ── Chat homophones neither checker sees ──
// Each rule only fires where the typed form cannot be right, so nothing correct
// is ever rewritten. The checkers then do the agreement ("les gens qui est
// chaud" → "qui sont chauds").

/** words after which "et" really is "and": pronouns, determiners, linking words */
const AFTER_AND = new Set((
    "moi toi lui elle elles eux nous vous il ils je j tu on les le la l un une des du de d mon ma mes ton ta tes son sa ses " +
    "notre nos votre vos leur leurs ce cet cette ces puis alors après apres aussi ou mais donc que qu qui quoi quand comme " +
    "si s y en à a au aux pour par avec sans tout tous toute toutes plus moins encore surtout même meme pas rien personne"
).split(" "));
const PARTICIPLE = String.raw`\p{L}+(?:é|ée|és|ées|i|ie|is|ies|u|ue|us|ues|it|ite|its|ites|t|ts)`;
const W = String.raw`(?<![\p{L}'’])`;
const E = String.raw`(?![\p{L}'’])`;

function matchCase(typed: string, fixed: string): string {
    return typed[0] && typed[0] !== typed[0].toLowerCase() ? fixed[0].toUpperCase() + fixed.slice(1) : fixed;
}

const CHAT_RULES: Array<[RegExp, (m: string, ...groups: string[]) => string]> = [
    // "t'est" and "j'est" do not exist: "je t'est dit" → "je t'ai dit", otherwise "t'es"
    [new RegExp(`${W}(je\\s+)t['’]est${E}`, "giu"), (_m, je) => `${je}t'ai`],
    [new RegExp(`${W}t['’]est${E}`, "giu"), m => matchCase(m, "t'es")],
    [new RegExp(`${W}j['’]est${E}`, "giu"), m => matchCase(m, "j'ai")],
    [new RegExp(`${W}c['’]et${E}`, "giu"), m => matchCase(m, "c'est")],
    // "il et malade", "les gens qui et chaud", "ça et grave" → est
    [new RegExp(`${W}(qui|il|elle|on|ça|ca|sa|cela|ceci)(\\s+)et(\\s+)(\\p{L}+)`, "giu"), (m, subject, s1, s2, next) =>
        AFTER_AND.has(next.toLowerCase()) ? m : `${subject}${s1}est${s2}${next}`],
    // "on ses vu", "il c'est trompé" → s'est
    [new RegExp(`${W}(on|il|elle|ça|ca)(\\s+)(?:ses|ces|cest|c['’]est)(\\s+)(${PARTICIPLE})${E}`, "giu"), (_m, subject, s1, s2, participle) =>
        `${subject}${s1}s'est${s2}${participle}`],
    // "je les est vu", "je l'est vu" → ai
    [new RegExp(`${W}(je\\s+)(les\\s+|la\\s+|le\\s+|l['’]|t['’]|te\\s+|vous\\s+|lui\\s+|leur\\s+|y\\s+|en\\s+)est(\\s+)(${PARTICIPLE})${E}`, "giu"), (_m, je, pronoun, s, participle) =>
        `${je}${pronoun}ai${s}${participle}`],
];

function applyChatRules(text: string, ranges: Array<[number, number]>): string {
    let result = text;
    for (const [re, fix] of CHAT_RULES) {
        result = result.replace(re, (m: string, ...args: any[]) => {
            const offset = args[args.length - 2] as number;
            if (ranges.some(([start, stop]) => offset < stop && start < offset + m.length)) return m;
            return fix(m, ...args.slice(0, -2));
        });
    }
    return result;
}

/** what follows the verb "a": a masculine past participle ("a mangé", "a dit", "a fait", "a pris") or "pas", "jamais"… */
const AFTER_HAS = /^(?:\p{L}+(?:é|és|i|is|it|its|u|us|t|ts|ert|aint)|pas|plus|jamais|rien|tout|toujours|déjà|deja|encore|bien|trop|besoin|envie|peur|raison|tort|faim|soif|froid|chaud|mal|été|eu)$/iu;

const PLURAL_DETERMINERS = new Set(["les", "des", "ces", "mes", "tes", "ses", "nos", "vos", "leurs", "aux", "quelques", "plusieurs"]);

function pluralOf(noun: string): string {
    if (/[sxz]$/i.test(noun)) return noun;
    if (/(?:eau|au|eu)$/i.test(noun)) return noun + "x";
    if (/al$/i.test(noun)) return noun.slice(0, -2) + "aux";
    return noun + "s";
}

/**
 * Fixes French grammar one error at a time, from the left, parsing again after
 * each fix: a fix often clears the next "error" ("il ma dit" → "m'a" makes
 * "dit" correct again). A suggestion is kept only when Grammalecte finds no
 * error left on that spot once it is in the sentence.
 */
export async function correctFrenchGrammar(_: unknown, text: string, protectedRanges: Array<[number, number]>): Promise<string> {
    const ruled = applyChatRules(text, protectedRanges);
    if (!grammalecte) {
        void loadGrammalecte();
        return ruled;
    }
    let result = ruled;
    // the chat rules change lengths by a character or two: shift the ranges after each change
    let ranges = ruled === text ? protectedRanges.map(([a, b]): [number, number] => [a, b]) : shiftRanges(text, ruled, protectedRanges);
    const skipped = new Set<string>();

    for (let fixes = 0; fixes < GL_MAX_FIXES; fixes++) {
        const error = glErrors(result).find(e =>
            !skipped.has(`${e.sRuleId}@${e.nStart}`) &&
            ![...ranges, ...keptRanges(result)].some(([start, stop]) => e.nStart < stop && start < e.nEnd)
        );
        if (!error) break;

        const original = result.slice(error.nStart, error.nEnd);
        const firstWord = plain(words(original)[0] ?? "");
        const suggestions = error.aSuggestions ?? [];
        // "qui jouent a fortnite": Grammalecte reads "a" as the verb ("ont");
        // without a past participle after it, the preposition "à" comes first
        const nextWord = /^\s*(\p{L}+)/u.exec(result.slice(error.nEnd))?.[1] ?? "";
        const preposition = original === "a" && !AFTER_HAS.test(nextWord) ? ["à"] : [];
        const candidates = [...preposition, ...suggestions]
            .slice(0, MAX_CANDIDATES)
            .map(straight)
            // Grammalecte sometimes includes the trailing space in the span ("si " → "s'")
            .map(s => original.endsWith(" ") && !s.endsWith(" ") && !s.endsWith("'") ? s + " " : s)
            .filter(s => isWordForWord(original.trim(), s.trim()) || (original.trim() !== s.trim() && /'$/.test(s)))
            .map((value, rank) => ({ value, rank, keepsFirst: plain(words(value)[0] ?? "") === firstWord, distance: levenshtein(plain(original), plain(value)) }))
            .sort((a, b) => Number(b.keepsFirst) - Number(a.keepsFirst) || a.distance - b.distance || a.rank - b.rank);

        const accepted = (start: number, end: number, value: string) => {
            const candidateText = result.slice(0, start) + value + result.slice(end);
            const stop = start + value.length;
            // hyphen remarks ("mecs la" → "mecs-là") are cosmetic and must not block a fix
            return !glErrors(candidateText).some(e => e.sType !== "tu" && e.nStart < stop && start < e.nEnd);
        };

        // "ces mec" → Grammalecte offers "ce mec": keep the determiner typed and put the noun in the plural
        let fix: { start: number; end: number; value: string; } | null = null;
        if (PLURAL_DETERMINERS.has(original.trim().toLowerCase())) {
            const next = /^(\s+)(\p{L}+)/u.exec(result.slice(error.nEnd));
            if (next) {
                const start = error.nStart;
                const end = error.nEnd + next[0].length;
                const value = original + next[1] + pluralOf(next[2]);
                if (value !== result.slice(start, end) && accepted(start, end, value)) fix = { start, end, value };
            }
        }
        if (!fix && !isInvariableFait(original, result.slice(error.nEnd))) {
            const chosen = candidates.find(({ value }) => accepted(error.nStart, error.nEnd, value));
            if (chosen) fix = { start: error.nStart, end: error.nEnd, value: chosen.value };
        }
        if (!fix) {
            skipped.add(`${error.sRuleId}@${error.nStart}`);
            continue;
        }

        result = result.slice(0, fix.start) + fix.value + result.slice(fix.end);
        const delta = fix.value.length - (fix.end - fix.start);
        const fixEnd = fix.end;
        ranges = ranges.map(([a, b]): [number, number] => a >= fixEnd ? [a + delta, b + delta] : [a, b]);
    }
    return result;
}

/** Moves the protected ranges along with the small edits of the chat rules (common prefix/suffix). */
function shiftRanges(before: string, after: string, ranges: Array<[number, number]>): Array<[number, number]> {
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
    const delta = after.length - before.length;
    return ranges.map(([a, b]): [number, number] => a >= prefix ? [a + delta, b + delta] : [a, b]);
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
