import { z } from 'zod';

/**
 * The message events as they arrive on the wire: the library keeps no message cache, so its events are not used.
 * Shapes: docs.discord.com/developers/events/gateway-events#messages and .../resources/message#message-object.
 */

/** DEFAULT and REPLY; every other type is a system message or an application's. */
export const MEMBER_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19]);
/** message_reference.type of a forward. */
const FORWARD = 1;

const id = z.string().regex(/^[0-9]{1,20}$/);
const time = z.string().max(40).transform(Date.parse).pipe(z.number());
const author = z.object({ id, bot: z.boolean().optional() });
const where = { guild_id: id, channel_id: id };

export const messagePayloads = {
  /** A direct message has no server. */
  scope: z.object({ guild_id: id }),
  create: z
    .object({
      ...where,
      id,
      type: z.int(),
      author,
      webhook_id: id.optional(),
      content: z.string(),
      timestamp: time,
      attachments: z.array(z.unknown()),
      sticker_items: z.array(z.unknown()).optional(),
      message_reference: z.object({ type: z.int().optional() }).optional(),
      member: z.object({ roles: z.array(id) }).optional(),
    })
    .transform(({ message_reference: reference, ...data }) => ({ ...data, forwarded: reference?.type === FORWARD })),
  // A field absent from an update is unknown, never empty.
  update: z.object({
    ...where,
    id,
    type: z.int().optional(),
    author: author.optional(),
    webhook_id: id.optional(),
    content: z.string().optional(),
    edited_timestamp: time.nullish(),
  }),
  delete: z.object({ ...where, id }),
  deleteBulk: z.object({ ...where, ids: z.array(id) }),
};
