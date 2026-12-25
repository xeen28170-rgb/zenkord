/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2023 Vendicated and contributors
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

import { proxyLazy } from "@utils/lazy";
import { cache, findByCodeLazy, find, filters } from "@webpack";

/**
 * Discord's i18n module is a Proxy that returns a function for *every*
 * property, so a naive "has useState/useEffect" check matches it and React
 * ends up being the i18n proxy (which renders `{locale, ast}` objects).
 *
 * Instead, only accept a module that really looks like the React namespace.
 */
function isReactModule(mod: any): mod is typeof import("react") {
    if (mod == null || (typeof mod !== "object" && typeof mod !== "function")) return false;

    try {
        // Cheaply reject known hostile proxies before touching more properties.
        const tag = mod[Symbol.toStringTag];
        if (tag === "IntlMessagesProxy" || tag === "ModuleCache" || tag === "DOMTokenList") return false;

        return typeof mod.createElement === "function"
            && typeof mod.createContext === "function"
            && typeof mod.Children === "object"
            && typeof mod.Component === "function"
            && typeof mod.useState === "function"
            && typeof mod.useEffect === "function";
    } catch {
        // Module still initialising (circular dependency) or throwing proxy
        return false;
    }
}

/**
 * Discord renders its titlebar before Webpack has necessarily flagged the React
 * module as loaded, so `findByProps` can return nothing during the very first
 * render. That used to make `React.createElement` undefined
 * (`a is not a function`).
 */
function findReact(): typeof import("react") {
    if (cache == null) return undefined as any;

    // Fast path: the exact same lookup Discord's own bundle does.
    const direct = find(filters.byProps("createElement", "useState", "useEffect", "Children"), { isIndirect: true });
    if (isReactModule(direct)) return direct;

    // Slow path: the module is cached but not marked `loaded` yet.
    for (const id in cache) {
        const mod = cache[id];
        if (mod == null || mod.exports == null) continue;

        let exports: any;
        try {
            exports = mod.exports;
        } catch {
            continue;
        }

        if (isReactModule(exports)) return exports;

        if (exports == null || typeof exports !== "object") continue;
        let tag: string | undefined;
        try {
            tag = exports[Symbol.toStringTag];
        } catch {
            continue;
        }
        if (tag === "IntlMessagesProxy" || tag === "ModuleCache" || tag === "DOMTokenList") continue;

        for (const key in exports) {
            let value: any;
            try {
                value = exports[key];
            } catch {
                continue;
            }
            if (isReactModule(value)) return value;
        }
    }

    return undefined as any;
}

export const React: typeof import("react") = proxyLazy(findReact, 20);

export const {
    useState,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useReducer,
    useCallback,
    useContext,
    useImperativeHandle
} = React;

const REACT_PORTAL_TYPE = Symbol.for("react.portal");

/**
 * Minimal but spec-compatible `createPortal`. Discord's react-dom build no
 * longer exports `createPortal` under a name webpack can find, which used to
 * crash every component calling `ReactDOM.createPortal` (e.g. the Dynamic
 * Island) with "createPortal is not a function".
 */
function createPortal(children: any, container: any, key?: string | null) {
    return {
        $$typeof: REACT_PORTAL_TYPE,
        key: key == null ? null : String(key),
        children,
        containerInfo: container,
        implementation: null
    } as any;
}

const reactDOMLazy: any = proxyLazy(
    () => find(filters.byProps("createPortal"), { isIndirect: true }),
    200
);

export const ReactDOM: typeof import("react-dom") = new Proxy({} as any, {
    get(_, prop) {
        switch (prop) {
            case "createPortal":
                return createPortal;
            case "flushSync":
                return reactDOMLazy?.flushSync ?? ((fn: () => void) => fn());
            default:
                return reactDOMLazy?.[prop as any];
        }
    }
});
// 299 is an error code used in createRoot and createPortal
export const createRoot: typeof import("react-dom/client").createRoot = findByCodeLazy("(299));", ".onRecoverableError");
