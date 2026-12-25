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

export const VencordFragment = /* #__PURE__*/ Symbol.for("react.fragment");

// Même symbole que le runtime JSX embarqué par Discord (React 19).
const REACT_ELEMENT_TYPE = Symbol.for("react.transitional.element");

function createElementWithoutReact(type, props, ...children) {
    const key = props != null && props.key !== undefined ? String(props.key) : null;

    const newProps = {};
    if (props != null) {
        for (const prop in props) {
            if (prop !== "key") newProps[prop] = props[prop];
        }
    }

    if (children.length === 1) newProps.children = children[0];
    else if (children.length > 1) newProps.children = children;

    return {
        $$typeof: REACT_ELEMENT_TYPE,
        type,
        key,
        ref: props?.ref ?? null,
        props: newProps,
        _owner: null
    };
}

export let VencordCreateElement = (...args) => {
    // Ne mémorise createElement que s'il est valide : si le tout premier appel arrive
    // avant que React soit résolu, on ne casse pas définitivement la fonction JSX.
    const createElement = Vencord.Webpack?.Common?.React?.createElement;
    if (typeof createElement === "function") {
        VencordCreateElement = createElement;
        return createElement(...args);
    }

    // React n'est pas encore résolu : on produit quand même un élément React
    // valide pour que le premier rendu de la barre de titre ne plante pas.
    return createElementWithoutReact(...args);
};
