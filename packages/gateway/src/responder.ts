import type { MessageSpec, ModalSpec, ReplyFile, ReplySpec } from '@empirecommunity/bot-contracts';
import type { Locales } from '@empirecommunity/bot-core';
import { MessageFlags, type RepliableInteraction } from 'discord.js';

import type { Renderer } from './render.js';

/** The one place that answers an interaction, and that remembers what has been answered. */

export type DeferMode = 'ephemeral' | 'public' | 'update';

/** The client default as well; repeated on every response so that no default is ever relied on. */
export const NO_MENTIONS = { parse: [], repliedUser: false } as const;

// The bot sends no embeds of its own, so a preview could only come from a link in someone's text.
const NO_PREVIEW = { flags: MessageFlags.SuppressEmbeds as const };

const attached = (file: ReplyFile | undefined) =>
  file && { files: [{ name: file.name, attachment: Buffer.from(file.content, 'utf8') }] };

const flagsFor = (isPublic: boolean) => (isPublic ? {} : { flags: MessageFlags.Ephemeral as const });

const messageFlags = (isPublic: boolean) => ({
  flags: isPublic
    ? ([MessageFlags.SuppressEmbeds] as const)
    : ([MessageFlags.Ephemeral, MessageFlags.SuppressEmbeds] as const),
});

export interface Responder {
  defer(mode: DeferMode): Promise<void>;
  reply(spec: ReplySpec): Promise<void>;
  update(spec: MessageSpec): Promise<void>;
  showModal(spec: ModalSpec): Promise<void>;
  /** A text of the router itself, such as a refusal or an error: always ephemeral. */
  notice(content: string): Promise<void>;
  /** Whether the member has been given something to see, or an update was acknowledged. */
  answered(): boolean;
}

export function createResponder(
  interaction: RepliableInteraction,
  renderer: Renderer,
  locales: () => Locales,
): Responder {
  let deferred: DeferMode | null = null;
  let sent = false;

  // A public text is in the language of the server; its gender is still that of who is answered.
  const voice = (isPublic: boolean) => {
    const { member, guild, gender } = locales();
    return { locale: isPublic ? guild : member, gender };
  };

  const send = async (content: string, components: object[], isPublic: boolean, file?: ReplyFile) => {
    const message = { content, components: components as never[], allowedMentions: NO_MENTIONS, ...attached(file) };
    if (!interaction.deferred && !interaction.replied) {
      await interaction.reply({ ...message, ...messageFlags(isPublic) });
    } else if (!sent && deferred !== 'update') {
      // The deferred reply: its visibility was fixed when it was deferred.
      await interaction.editReply({ ...message, ...NO_PREVIEW });
    } else {
      await interaction.followUp({ ...message, ...messageFlags(isPublic) });
    }
    sent = true;
  };

  const messageComponent = () => {
    if (interaction.isMessageComponent()) return interaction;
    throw new Error('only a component can update its message');
  };

  return {
    async defer(mode) {
      if (mode === 'update') await messageComponent().deferUpdate();
      else await interaction.deferReply(flagsFor(mode === 'public'));
      deferred = mode;
    },

    async reply(spec) {
      const isPublic = spec.public === true;
      const fixed = deferred === 'ephemeral' || deferred === 'public';
      if (fixed && !sent && isPublic !== (deferred === 'public')) {
        throw new Error('the reply does not match the visibility the declaration deferred with');
      }
      const { content, components } = renderer.message(spec, voice(isPublic));
      let first = true;
      // One file in each message, so that no request grows past what Discord takes, and the next one is made only when
      // the one before is sent. shortcut: the interaction takes them for 15 minutes; an export of more files than that
      // allows would need another way to reach the member.
      for await (const file of spec.files ?? []) {
        if (isPublic) throw new Error('a file goes only in a reply that one person reads');
        if (first) await send(content, components, isPublic, file);
        else await interaction.followUp({ allowedMentions: NO_MENTIONS, ...attached(file), ...messageFlags(false) });
        first = false;
      }
      if (first) await send(content, components, isPublic);
    },

    async update(spec) {
      const component = messageComponent();
      if (sent || deferred === 'ephemeral' || deferred === 'public') {
        throw new Error('the message can be updated only once, and not after a reply');
      }
      const isPrivate = component.message.flags.has(MessageFlags.Ephemeral);
      const { content, components } = renderer.message(spec, voice(!isPrivate));
      const message = { content, components: components as never[], allowedMentions: NO_MENTIONS, ...NO_PREVIEW };
      if (deferred === 'update') await component.editReply(message);
      else await component.update(message);
      sent = true;
    },

    async showModal(spec) {
      if (interaction.isModalSubmit()) throw new Error('a modal cannot open another one');
      if (deferred !== null || sent) throw new Error('a modal is the first response: nothing before it');
      await interaction.showModal(renderer.modal(spec.action, spec.shortId, voice(false), spec.values) as never);
      sent = true;
    },

    async notice(content) {
      // A public placeholder cannot become private: it is removed and the text goes in an ephemeral follow-up.
      if (deferred === 'public' && !sent) {
        await interaction.deleteReply();
        await interaction.followUp({ content, allowedMentions: NO_MENTIONS, ...messageFlags(false) });
        sent = true;
        return;
      }
      await send(content, [], false);
    },

    answered: () => sent || deferred === 'update',
  };
}
