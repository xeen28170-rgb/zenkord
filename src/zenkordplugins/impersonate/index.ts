/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";
import { FluxDispatcher, SnowflakeUtils, UserStore } from "@webpack/common";

const DEFAULT_DELAY_SECONDS = 0.5;

export default definePlugin({
    name: "Impersonate",
    description: "Locally simulates a message sent by any user via the /impersonate command. Only visible to you.",
    authors: [Devs.BigDuck],
    dependencies: ["CommandsAPI"],

    commands: [
        {
            name: "impersonate",
            description: "Impersonate a user.",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    type: ApplicationCommandOptionType.USER,
                    name: "user",
                    description: "The user you wish to impersonate.",
                    required: true
                },
                {
                    type: ApplicationCommandOptionType.STRING,
                    name: "message",
                    description: "The message you would like this user to say.",
                    required: true
                },
                {
                    type: ApplicationCommandOptionType.CHANNEL,
                    name: "channel",
                    description: "Channel the impersonated message should appear in.",
                    required: false
                },
                {
                    type: ApplicationCommandOptionType.INTEGER,
                    name: "delay",
                    description: "Delay before the impersonated message appears (in seconds).",
                    required: false
                }
            ],
            execute: (args, ctx) => {
                const user = UserStore.getUser(findOption<string>(args, "user", ""));
                if (!user) return sendBotMessage(ctx.channel.id, { content: "User not found." });

                const channelId = findOption(args, "channel", ctx.channel.id);
                const delay = findOption<number>(args, "delay");
                const content = findOption(args, "message", "");

                if (delay) FluxDispatcher.dispatch({ type: "TYPING_START", channelId, userId: user.id });

                setTimeout(() => {
                    const id = SnowflakeUtils.fromTimestamp(Date.now());
                    FluxDispatcher.dispatch({
                        type: "MESSAGE_CREATE",
                        channelId,
                        optimistic: false,
                        isPushNotification: false,
                        message: {
                            id,
                            nonce: id,
                            channel_id: channelId,
                            content,
                            type: 0,
                            flags: 0,
                            tts: false,
                            pinned: false,
                            mention_everyone: false,
                            mention_roles: [],
                            mentions: [],
                            attachments: [],
                            embeds: [],
                            components: [],
                            edited_timestamp: null,
                            timestamp: new Date().toISOString(),
                            author: {
                                id: user.id,
                                username: user.username,
                                global_name: user.globalName,
                                avatar: user.avatar,
                                discriminator: user.discriminator ?? "0",
                                public_flags: user.publicFlags,
                                premium_type: user.premiumType,
                                banner: user.banner,
                                avatar_decoration_data: user.avatarDecorationData
                                    ? { asset: user.avatarDecorationData.asset, sku_id: user.avatarDecorationData.skuId }
                                    : null
                            }
                        }
                    });
                }, (delay ?? DEFAULT_DELAY_SECONDS) * 1000);
            }
        }
    ]
});
