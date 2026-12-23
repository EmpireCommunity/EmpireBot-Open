import type { AlertLine, AlertTarget } from '@empirecommunity/bot-core';
import type { Translator } from '@empirecommunity/bot-i18n';
import { MessageFlags, type REST, Routes } from 'discord.js';

import { escapeParams } from './render.js';

/** Change alerts as messages of the bot, in a channel or by direct message. */

const MAX_CONTENT = 2000;

/** As many messages as the lines take: a line is never left out, one too long for a message is cut. */
export function alertMessages(translator: Translator, locale: string, lines: readonly AlertLine[]): string[] {
  const messages: string[] = [];
  for (const { key, params } of lines) {
    const text = translator.translate(locale, key, escapeParams(params)).slice(0, MAX_CONTENT);
    const last = messages.at(-1);
    if (last !== undefined && last.length + text.length < MAX_CONTENT) messages[messages.length - 1] = `${last}\n${text}`;
    else messages.push(text);
  }
  return messages;
}

/**
 * docs.discord.com/developers/resources/message#create-message and /resources/user#create-dm. `opened` keeps the
 * direct message channel of each owner, which is asked for once. `signal` aborts the requests, those still queued
 * included.
 */
export async function sendAlert(
  rest: REST,
  to: AlertTarget,
  messages: readonly string[],
  opened: Map<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  let channelId = 'channelId' in to ? to.channelId : opened.get(to.ownerId);
  if (channelId === undefined && 'ownerId' in to) {
    const answer = await rest.post(Routes.userChannels(), { body: { recipient_id: to.ownerId }, signal });
    channelId = (answer as { id: string }).id;
    opened.set(to.ownerId, channelId);
  }
  for (const content of messages) {
    // The wire names: the library converts its own options, not a body given to REST.
    const body = { content, allowed_mentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
    await rest.post(Routes.channelMessages(String(channelId)), { body, signal });
  }
}
