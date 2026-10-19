/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { closeModal, ModalContent, ModalFooter, ModalHeader, ModalProps, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { React, Text } from "@webpack/common";

export type PreviewChoice = "corrected" | "original" | "cancel";

interface DiffPart {
    text: string;
    kind: "same" | "removed" | "added";
}

/** Word-level diff (longest common subsequence), whitespace kept with each word. */
export function diffWords(before: string, after: string): DiffPart[] {
    const a = before.match(/\s*\S+/g) ?? [];
    const b = after.match(/\s*\S+/g) ?? [];
    const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            lcs[i][j] = a[i].trim() === b[j].trim() ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }

    const parts: DiffPart[] = [];
    const push = (text: string, kind: DiffPart["kind"]) => {
        const last = parts[parts.length - 1];
        if (last?.kind === kind) last.text += text;
        else parts.push({ text, kind });
    };
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
        if (a[i].trim() === b[j].trim()) { push(b[j], "same"); i++; j++; }
        else if (lcs[i + 1][j] >= lcs[i][j + 1]) push(a[i++], "removed");
        else push(b[j++], "added");
    }
    while (i < a.length) push(a[i++], "removed");
    while (j < b.length) push(b[j++], "added");
    return parts;
}

const STYLES: Record<DiffPart["kind"], React.CSSProperties> = {
    same: {},
    removed: {
        color: "var(--text-feedback-critical, var(--status-danger))",
        textDecoration: "line-through",
        opacity: 0.8,
    },
    added: {
        color: "var(--text-feedback-positive, var(--status-positive))",
        fontWeight: 600,
        background: "color-mix(in srgb, var(--status-positive) 15%, transparent)",
        borderRadius: 3,
    },
};

function PreviewModal({ modalProps, original, corrected, isEdit, choose }: {
    modalProps: ModalProps;
    original: string;
    corrected: string;
    isEdit: boolean;
    choose(choice: PreviewChoice): void;
}) {
    const parts = React.useMemo(() => diffWords(original, corrected), [original, corrected]);

    React.useEffect(() => {
        // Enter sends the correction; Escape is already handled by the modal (cancel)
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
            e.preventDefault();
            e.stopPropagation();
            choose("corrected");
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [choose]);

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM}>
            <ModalHeader>
                <Text variant="heading-lg/semibold">{isEdit ? "Correction de la modification" : "Correction du message"}</Text>
            </ModalHeader>
            <ModalContent>
                <div style={{ padding: "12px 0", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 16, lineHeight: 1.5, color: "var(--text-default, var(--text-normal))" }}>
                    {parts.map((part, i) => <span key={i} style={STYLES[part.kind]}>{part.text}</span>)}
                </div>
                <Text variant="text-xs/normal" style={{ color: "var(--text-muted)", paddingBottom: 12 }}>
                    Entrée : envoyer la correction · Échap : revenir au message
                </Text>
            </ModalContent>
            <ModalFooter>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", width: "100%" }}>
                    <Button variant="secondary" onClick={() => choose("cancel")}>Modifier</Button>
                    <Button variant="secondary" onClick={() => choose("original")}>Envoyer sans correction</Button>
                    <Button variant="positive" onClick={() => choose("corrected")}>Envoyer la correction</Button>
                </div>
            </ModalFooter>
        </ModalRoot>
    );
}

/** Shows the corrected message and waits for the user's choice. */
export function askToConfirm(original: string, corrected: string, isEdit: boolean): Promise<PreviewChoice> {
    return new Promise(resolve => {
        let settled = false;
        let key = "";
        const choose = (choice: PreviewChoice) => {
            if (settled) return;
            settled = true;
            resolve(choice);
            closeModal(key);
        };
        key = openModal(
            props => <PreviewModal modalProps={props} original={original} corrected={corrected} isEdit={isEdit} choose={choose} />,
            { onCloseCallback: () => choose("cancel") }
        );
    });
}
