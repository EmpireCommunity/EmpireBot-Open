import type { ButtonSpec, ComponentContext, HandlerContext, MessageSpec } from '@empirecommunity/bot-contracts';
import type { Staff } from '@empirecommunity/bot-core';

/** What the screens of /bot have in common: a command answers with one, its components replace it. */

export type Screen =
  | { readonly ok: true; readonly screen: MessageSpec }
  | { readonly ok: false; readonly reasonKey: string };

export const staffOf = ({ actor, interaction, channelId }: HandlerContext): Staff => ({ actor, interaction, channelId });

/** Redraws the screen with what is stored now, then says why the choice was not applied, if it was not. */
export async function redraw(
  context: ComponentContext,
  screen: Screen,
  refusal?: string | MessageSpec | null,
): Promise<void> {
  if (!screen.ok) return context.reply({ key: screen.reasonKey });
  await context.update(screen.screen);
  if (refusal) await context.reply(typeof refusal === 'string' ? { key: refusal } : refusal);
}

/** A select menu shows 25 at most. */
export const PAGE_SIZE = 25;

export const pageNumber = (shortId: string): number => (/^[0-9]{1,4}$/.test(shortId) ? Number(shortId) : 0);

export function pageOf<Item>(items: readonly Item[], page: number): readonly Item[] {
  return items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
}

export function pageButtons(action: string, total: number, page: number): ButtonSpec[] {
  const button = (to: number, label: string) => ({ action, shortId: String(to), labelKey: `core.screen.${label}` });
  return [
    ...(page > 0 ? [button(page - 1, 'previous')] : []),
    ...((page + 1) * PAGE_SIZE < total ? [button(page + 1, 'next')] : []),
  ];
}
