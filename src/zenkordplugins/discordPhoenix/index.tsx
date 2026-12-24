/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Notice } from "@components/Notice";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { Alerts, showToast, Toasts, useEffect, useState } from "@webpack/common";

const logger = new Logger("DiscordPhoenix");

type Distribution = "phoenix" | "app";

interface PhoenixNativeApp {
    beginDistributionSwitch?(distribution: Distribution): Promise<string>;
    finishDistributionSwitch?(): Promise<void>;
    isPhoenixInstalled?(): Promise<boolean>;
    selectLauncherDistribution?(distribution: Distribution): Promise<string>;
    updatePhoenix?(): Promise<string>;
    canInstallPhoenix?(): Promise<boolean>;
    getVersion?(): string;
}

function nativeApp(): PhoenixNativeApp | null {
    return (window as any).DiscordNative?.app ?? null;
}

const switchMessages: Record<string, string> = {
    "not-installed": "Phoenix n'est pas installé sur ce PC.",
    unavailable: "Cette version de Discord ne permet pas de basculer vers Phoenix.",
    busy: "Un basculement est déjà en cours, réessaie dans un instant.",
    failed: "Le basculement a échoué. Regarde la console pour plus de détails.",
    unchanged: "Discord Phoenix est déjà le client sélectionné.",
    started: "Discord Phoenix démarre..."
};

const selectMessages: Record<string, string> = {
    selected: "Discord classique (Electron) sera utilisé au prochain démarrage.",
    unchanged: "Discord classique est déjà le client sélectionné.",
    "not-installed": "Le client Discord classique est introuvable.",
    busy: "Un basculement est déjà en cours, réessaie dans un instant.",
    failed: "Impossible de changer le client sélectionné.",
    unavailable: "Cette version de Discord ne permet pas de changer de client."
};

// updatePhoenix() only resolves once the update pass is over, so "updated" means it is done.
const installMessages: Record<string, string> = {
    updated: "Discord Phoenix est installé et à jour.",
    busy: "Une mise à jour de Phoenix est déjà en cours, réessaie dans un instant.",
    preempted: "La mise à jour de Phoenix a été interrompue par Discord, réessaie dans un instant.",
    "retry-later": "La dernière mise à jour de Phoenix a échoué, Discord impose une pause. Réessaie plus tard.",
    failed: "La mise à jour de Phoenix a échoué, réessaie plus tard.",
    unavailable: "Le téléchargement de Phoenix n'est pas disponible."
};

function toastFor(message: string, type = Toasts.Type.MESSAGE) {
    showToast(message, type);
}

async function switchToPhoenix() {
    const app = nativeApp();
    if (!app?.beginDistributionSwitch) {
        toastFor("Discord Phoenix n'est pas disponible sur cette version de Discord.", Toasts.Type.FAILURE);
        return;
    }

    Alerts.show({
        title: "Passer à Discord Phoenix (Rust) ?",
        body: (
            <div>
                <p>Discord va redémarrer avec le nouveau client natif écrit en Rust.</p>
                <p>
                    <strong>Attention :</strong> Zenkord et tes plugins ne fonctionnent pas dans Phoenix.
                    Tes paramètres et ta session Discord seront conservés.
                </p>
                <p>
                    <strong>Accès :</strong> Phoenix est en déploiement progressif chez Discord. Si ton compte
                    n'est pas encore éligible, Phoenix affichera « No Access » avec un bouton pour revenir en arrière.
                </p>
            </div>
        ),
        confirmText: "Redémarrer dans Phoenix",
        cancelText: "Annuler",
        confirmColor: "red",
        onConfirm: async () => {
            try {
                const result = await app.beginDistributionSwitch!("phoenix");
                logger.info("beginDistributionSwitch(phoenix):", result);

                if (result !== "started") {
                    toastFor(switchMessages[result] ?? `Résultat inattendu : ${result}`, Toasts.Type.FAILURE);
                    return;
                }

                // Quits the Electron client and relaunches through the launcher,
                // which now starts Phoenix.
                await app.finishDistributionSwitch?.();
            } catch (e) {
                logger.error("Failed to switch to Phoenix", e);
                toastFor("Impossible de lancer Discord Phoenix.", Toasts.Type.FAILURE);
            }
        }
    });
}

async function installPhoenix() {
    const app = nativeApp();
    if (!app?.updatePhoenix) {
        toastFor("L'installation de Phoenix n'est pas disponible sur cette version de Discord.", Toasts.Type.FAILURE);
        return;
    }

    try {
        const canInstall = await app.canInstallPhoenix?.();
        if (!canInstall) {
            toastFor("Phoenix ne peut pas être installé sur ce PC (Windows ou installation de Discord non pris en charge).", Toasts.Type.FAILURE);
            return;
        }

        toastFor("Téléchargement de Discord Phoenix en cours...", Toasts.Type.MESSAGE);
        const result = await app.updatePhoenix!();
        logger.info("updatePhoenix():", result);

        toastFor(installMessages[result] ?? `Résultat inattendu : ${result}`, result === "updated" ? Toasts.Type.SUCCESS : Toasts.Type.FAILURE);
    } catch (e) {
        logger.error("Failed to install Phoenix", e);
        toastFor("Impossible de télécharger Discord Phoenix.", Toasts.Type.FAILURE);
    }
}

async function selectElectron() {
    const app = nativeApp();
    if (!app?.selectLauncherDistribution) {
        toastFor("Impossible de changer de client sur cette version de Discord.", Toasts.Type.FAILURE);
        return;
    }

    try {
        const result = await app.selectLauncherDistribution("app");
        logger.info("selectLauncherDistribution(app):", result);
        toastFor(selectMessages[result] ?? `Résultat inattendu : ${result}`, result === "selected" || result === "unchanged" ? Toasts.Type.SUCCESS : Toasts.Type.FAILURE);
    } catch (e) {
        logger.error("Failed to select the Electron distribution", e);
        toastFor("Impossible de revenir à Discord classique.", Toasts.Type.FAILURE);
    }
}

function PhoenixPanel() {
    const app = nativeApp();
    const [installed, setInstalled] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);

    async function refreshStatus() {
        if (!app?.isPhoenixInstalled) {
            setInstalled(false);
            return;
        }

        try {
            setInstalled(await app.isPhoenixInstalled());
        } catch (e) {
            logger.warn("Could not check the Phoenix installation", e);
            setInstalled(null);
        }
    }

    useEffect(() => {
        void refreshStatus();
    }, []);

    const supported = typeof app?.beginDistributionSwitch === "function";
    const electronPath = app?.getVersion
        ? `%LOCALAPPDATA%\\Discord\\app-${app.getVersion()}\\Discord.exe`
        : "%LOCALAPPDATA%\\Discord\\app-<version>\\Discord.exe";

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
                <strong>État : </strong>
                {!supported
                    ? "non pris en charge par cette version de Discord"
                    : installed === null
                        ? "vérification..."
                        : installed
                            ? "Discord Phoenix est installé"
                            : "Discord Phoenix n'est pas installé"}
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <Button
                    disabled={!supported || busy}
                    onClick={async () => {
                        setBusy(true);
                        try {
                            await switchToPhoenix();
                        } finally {
                            setBusy(false);
                        }
                    }}
                >
                    Lancer Discord Phoenix (Rust)
                </Button>

                <Button
                    variant="secondary"
                    disabled={!supported || busy}
                    onClick={async () => {
                        setBusy(true);
                        try {
                            await installPhoenix();
                            await refreshStatus();
                        } finally {
                            setBusy(false);
                        }
                    }}
                >
                    Installer / mettre à jour Phoenix
                </Button>

                <Button variant="secondary" disabled={busy} onClick={selectElectron}>
                    Revenir à Discord classique
                </Button>
            </div>

            <Notice.Warning>
                Phoenix est le nouveau client natif de Discord, en accès progressif contrôlé par les serveurs
                de Discord : si ton compte n'est pas encore éligible, Phoenix affiche « No Access » et propose
                de revenir à la version précédente.
                Zenkord ne peut pas s'y injecter : tes plugins sont désactivés dans Phoenix.
                Pour revenir, lance directement <code>{electronPath}</code>, puis clique sur
                « Revenir à Discord classique ».
            </Notice.Warning>
        </div>
    );
}

const settings = definePluginSettings({
    panel: {
        type: OptionType.COMPONENT,
        component: () => <PhoenixPanel />
    }
});

export default definePlugin({
    name: "DiscordPhoenix",
    enabledByDefault: true,
    description: "Bascule entre Discord classique (Electron) et le nouveau client Rust de Discord (Phoenix).",
    authors: [{ name: "Zenkord", id: 0n }],
    settings,
    settingsAboutComponent: () => (
        <Notice.Warning>
            Phoenix est un client natif : Zenkord et tous les plugins seront inactifs lorsque tu l'utilises.
        </Notice.Warning>
    ),

    start() {
        const app = nativeApp();
        const supported = typeof app?.beginDistributionSwitch === "function";
        logger.info("Phoenix support:", supported ? "available" : "unavailable");

        if (supported) {
            app.isPhoenixInstalled?.()
                .then(installed => logger.info("Phoenix installed:", installed))
                .catch(e => logger.warn("Could not check the Phoenix installation", e));
        }
    }
});
