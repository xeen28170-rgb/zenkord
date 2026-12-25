/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2022 Vendicated and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { app } from "electron";
import EventEmitter from "events";
import { dirname, join } from "path";

import { findStaleSibling, patchResourcesDir } from "./applyHostPatch";

const PATCHER_PATH = join(__dirname, "patcher.js");

function patchLatest(reason: string) {
    if (process.env.DISABLE_UPDATER_AUTO_PATCHING) return;

    try {
        const stale = findStaleSibling(dirname(process.execPath));
        if (!stale) return;

        if (patchResourcesDir(stale, PATCHER_PATH)) {
            console.info(`[Zenkord] Repatched Discord after host update (${reason})`);
        }
    } catch (err) {
        console.error(`[Zenkord] Failed to repatch Discord after host update (${reason})`, err);
    }
}

// Discord's new updater emits host-updated before relaunching into the new
// version. Intercepting the event catches updates even when we could not attach
// to the updater instance exposed by discord_desktop_core.
EventEmitter.prototype.emit = new Proxy(EventEmitter.prototype.emit, {
    apply(target, thisArg, args) {
        if (args[0] === "host-updated") patchLatest("host-updated");
        return Reflect.apply(target, thisArg, args);
    }
});

// Discord's Win32 updater calls app.quit() on restart and opens the new
// version on will-quit, so both hooks are needed for the legacy updater.
app.on("before-quit", () => patchLatest("before-quit"));
app.on("will-quit", () => patchLatest("will-quit"));

// If a previous update was interrupted, patch any newer sibling before Discord
// gets a chance to launch it.
patchLatest("startup");
