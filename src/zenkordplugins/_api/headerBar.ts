/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Les patches HeaderBarAPI sont dans src/plugins/_api/headerBar.ts
// Stub conservé pour garder le nom de plugin HeaderBarAPIEquicord dans les réglages existants

import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";

export default definePlugin({
    name: "HeaderBarAPIEquicord",
    description: "Equicord extension stub for HeaderBarAPI",
    authors: [Devs.prism],
    hidden: true,
    patches: []
});
