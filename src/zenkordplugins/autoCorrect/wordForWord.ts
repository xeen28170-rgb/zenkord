/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Keeps an AI correction word for word. The original message and the model's
// answer are aligned word by word; a word of the answer is only kept when it is
// a correction of the word typed (spelling, accent, conjugation, agreement,
// homophone, missing apostrophe). Any word the model added is dropped and any
// word it removed is put back, so a rewording can never reach the message.

interface Token {
    text: string;
    start: number;
    end: number;
}

// words keep their inner apostrophes and hyphens ("j'ai", "qu'est-ce", "mecs-là")
// and a trailing apostrophe ("j'" in "j'en"); @@0@@ placeholders count as words
const WORD = /[\p{L}\p{N}@]+(?:['’-][\p{L}\p{N}@]+)*['’]?/gu;

function tokens(text: string): Token[] {
    return [...text.matchAll(WORD)].map(m => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

function plain(s: string): string {
    return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’-]/g, "");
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

// Forms that sound alike or belong to the same short verb, too far apart in
// spelling for the distance check.
const SAME_GROUP = [
    "suis es est sommes êtes etes sont et ai",
    "ai as a à avons avez ont on",
    "ces ses c'est s'est sait sais cest",
    "ma m'a m'as mon",
    "ta t'a t'as t'es tes t'est t'ai",
    "la là l'a l'as",
    "les l'ai l'est l'es",
    "j'est j'ai",
    "sa ça ca",
    "ce se ceux",
    "peu peut peux",
    "mes mais met mets m'est",
    "quel quelle quels quelles qu'elle qu'elles",
    "quand quant qu'en",
    "leur leurs",
    "tout tous toute toutes",
    "dans d'en",
    "ni n'y",
    "si s'y",
].map(group => new Set(group.split(" ")));

const lower = (s: string) => s.toLowerCase().replace(/’/g, "'");
const ELIDED = /^\p{L}{1,3}'/u;

/** Is `fixed` a correction of `typed` rather than a different word? */
export function isCorrectionOf(typed: string, fixed: string): boolean {
    const a = lower(typed);
    const b = lower(fixed);
    if (a === b) return true;
    if (SAME_GROUP.some(group => group.has(a) && group.has(b))) return true;
    const pa = plain(a);
    const pb = plain(b);
    if (pa === pb) return true;
    // an elided pronoun is a word of its own: "t'es" → "es" drops it, "es" → "t'es" adds one
    if (ELIDED.test(a) && !ELIDED.test(b)) return false;
    if (ELIDED.test(b) && !ELIDED.test(a) && (pa[0] !== pb[0] || pa.length < 4)) return false;
    // short words: one letter ("c'est" → "ce" is another word, "fou" → "fous" is not)
    const longest = Math.max(pa.length, pb.length);
    const limit = longest <= 4 ? 1 : longest <= 6 ? 2 : 3;
    return levenshtein(pa, pb) <= limit;
}

/**
 * Several words ↔ one: only a join or split marked by an apostrophe or a hyphen
 * ("si il" → "s'il", "vas y" → "vas-y", "quesque" → "qu'est-ce que"). Without
 * one it is a word added or removed ("sais" → "ne sais", "lance" → "lance la").
 */
function isJoinOrSplit(typed: string[], fixed: string[]): boolean {
    const many = typed.length > 1 ? typed : fixed;
    const one = typed.length > 1 ? fixed[0] : typed[0];
    const marked = typed.length > 1 ? /['’-]/.test(one) : many.some(w => /['’-]/.test(w));
    if (!marked) return false;
    const pa = plain(typed.join(""));
    const pb = plain(fixed.join(""));
    if (many.some(w => plain(w) === plain(one))) return false;
    if (typed.length > 1) return levenshtein(pa, pb) <= 1;
    return levenshtein(pa, pb) <= Math.min(3, Math.max(1, Math.floor(Math.max(pa.length, pb.length) / 3)));
}

function withCaseOf(model: string, text: string): string {
    const first = model.charAt(0);
    return first && first !== first.toLowerCase() ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

type Step =
    | { kind: "pair"; from: [number, number]; to: [number, number]; }
    | { kind: "dropped"; at: number; } // a typed word the model removed
    | { kind: "added"; at: number; }; // a word the model added

const WORD_CHANGE_COST = 1;
const REJECTED_COST = 3;
const ADD_REMOVE_COST = 4;
const MAX_JOIN = 3;

/** Aligns the typed words with the answer's words (cheapest edit path). */
function align(typed: Token[], fixed: Token[]): Step[] {
    const n = typed.length;
    const m = fixed.length;
    const cost: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(Infinity));
    const back: Array<Array<Step | null>> = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(null));
    cost[0][0] = 0;

    const relax = (i: number, j: number, value: number, step: Step) => {
        if (value < cost[i][j]) {
            cost[i][j] = value;
            back[i][j] = step;
        }
    };

    for (let i = 0; i <= n; i++) {
        for (let j = 0; j <= m; j++) {
            const here = cost[i][j];
            if (here === Infinity) continue;
            // k typed words ↔ l answer words: 1↔1, joins ("si il" → "s'il"), splits ("quesque" → "qu'est-ce que")
            for (let k = 1; k <= MAX_JOIN && i + k <= n; k++) {
                for (let l = 1; l <= MAX_JOIN && j + l <= m; l++) {
                    if (k > 1 && l > 1) continue;
                    const a = typed.slice(i, i + k).map(t => t.text);
                    const b = fixed.slice(j, j + l).map(t => t.text);
                    const step: Step = { kind: "pair", from: [i, i + k], to: [j, j + l] };
                    if (k === 1 && l === 1) {
                        if (lower(a[0]) === lower(b[0])) relax(i + 1, j + 1, here, step);
                        else relax(i + 1, j + 1, here + (isCorrectionOf(a[0], b[0]) ? WORD_CHANGE_COST : REJECTED_COST), step);
                    } else if (isJoinOrSplit(a, b)) {
                        relax(i + k, j + l, here + WORD_CHANGE_COST, step);
                    }
                }
            }
            if (i < n) relax(i + 1, j, here + ADD_REMOVE_COST, { kind: "dropped", at: i });
            if (j < m) relax(i, j + 1, here + ADD_REMOVE_COST, { kind: "added", at: j });
        }
    }

    const steps: Step[] = [];
    let i = n;
    let j = m;
    while (i > 0 || j > 0) {
        const step = back[i][j]!;
        steps.push(step);
        if (step.kind === "pair") { i = step.from[0]; j = step.to[0]; }
        else if (step.kind === "dropped") i--;
        else j--;
    }
    return steps.reverse();
}

/**
 * Applies only the word-for-word part of `fixed` to `typed`. The answer's
 * punctuation and capitals are kept; its added, removed or reworded words are not.
 */
export function keepWordForWord(typed: string, fixed: string): string {
    const typedWords = tokens(typed);
    const fixedWords = tokens(fixed);
    if (!typedWords.length || !fixedWords.length) return typed;

    // edits on the answer, applied from the end so the offsets stay valid
    const edits: Array<{ start: number; end: number; text: string; }> = [];
    let lastEnd = 0;
    for (const step of align(typedWords, fixedWords)) {
        if (step.kind === "pair") {
            const typedSpan = typedWords.slice(...step.from).map(t => t.text);
            const fixedSpan = fixedWords.slice(...step.to);
            const fixedTexts = fixedSpan.map(t => t.text);
            const accepted = typedSpan.length === 1 && fixedTexts.length === 1
                ? isCorrectionOf(typedSpan[0], fixedTexts[0])
                : isJoinOrSplit(typedSpan, fixedTexts);
            if (!accepted) {
                edits.push({
                    start: fixedSpan[0].start,
                    end: fixedSpan[fixedSpan.length - 1].end,
                    text: withCaseOf(fixedTexts[0], typedSpan.join(" ")),
                });
            }
            lastEnd = fixedSpan[fixedSpan.length - 1].end;
        } else if (step.kind === "added") {
            const word = fixedWords[step.at];
            edits.push({ start: word.start, end: word.end, text: "" });
            lastEnd = word.end;
        } else {
            // put the removed word back after the previous answer word
            edits.push({ start: lastEnd, end: lastEnd, text: (lastEnd > 0 ? " " : "") + typedWords[step.at].text + (lastEnd === 0 ? " " : "") });
        }
    }

    let result = fixed;
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
        result = result.slice(0, start) + text + result.slice(end);
    }
    // tidy the gaps left by removed words (the space before ? ! : ; is French typography: kept)
    result = result
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ +([,.)])/g, "$1")
        .replace(/([,;:])(?=\s*[,.!?])/g, "")
        .replace(/^[\s,;:]+|\s+$/g, "");
    return withCaseOf(fixed.trimStart(), result);
}
