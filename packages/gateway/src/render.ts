import {
  buildCustomId,
  type ButtonSpec,
  type ComponentDeclaration,
  type Gender,
  type MessageParams,
  type MessageSpec,
  type ModalFieldDeclaration,
} from '@empirecommunity/bot-contracts';
import type { Translator } from '@empirecommunity/bot-i18n';
import { ButtonStyle, ComponentType, escapeMarkdown, TextInputStyle } from 'discord.js';

/** i18n keys to what Discord receives. Nothing here can mention anyone: the sender sets the allowed mentions. */

const MAX_CONTENT = 2000;
const MAX_BUTTONS = 25;
const BUTTONS_PER_ROW = 5;
const MAX_LABEL = 80;
const STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
} as const;

// The library's own masked link option escapes only the first link of a line, so every "[" is escaped here, after it
// has doubled the backslashes already there; "<" too, which opens mentions, command links and timestamps. It leaves
// quotes and subtext alone, which start a line.
const escape = (value: string | number) =>
  escapeMarkdown(String(value), { heading: true, bulletedList: true, numberedList: true })
    .replaceAll('[', '\\[')
    .replaceAll('<', '\\<')
    .replace(/^(\s*)(>|-#)/gm, '$1\\$2');

/**
 * Parameters often come from members or outside sources, so every text is escaped. A number cannot form anything and
 * stays a number: the translator picks the plural form from it.
 */
export function escapeParams(params: MessageParams = {}): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => [name, typeof value === 'number' ? value : escape(value)]),
  );
}

export interface Renderer {
  message(spec: MessageSpec, voice: Voice): { content: string; components: object[] };
  modal(action: string, shortId: string, voice: Voice): object;
}

/** The language of a text and the gender of who it speaks to. */
export interface Voice {
  readonly locale: string;
  readonly gender: Gender | null;
}

export function createRenderer(
  translator: Translator,
  moduleId: string,
  component: (action: string) => ComponentDeclaration | undefined,
): Renderer {
  const declared = (action: string, type: 'button' | 'modal') => {
    const declaration = component(action);
    if (declaration?.type !== type) throw new Error(`module ${moduleId} declares no ${type} "${action}"`);
    return declaration;
  };

  const say = ({ locale, gender }: Voice, key: string, params?: Record<string, string | number>) =>
    translator.translate(locale, key, params, gender ?? undefined);

  const button = (spec: ButtonSpec, voice: Voice) => {
    declared(spec.action, 'button');
    return {
      type: ComponentType.Button,
      style: STYLES[spec.style ?? 'secondary'],
      label: say(voice, spec.labelKey).slice(0, MAX_LABEL),
      custom_id: buildCustomId({ module: moduleId, action: spec.action, shortId: spec.shortId }),
    };
  };

  const rows = (buttons: readonly ButtonSpec[], voice: Voice) => {
    if (buttons.length > MAX_BUTTONS) throw new Error(`more than ${MAX_BUTTONS} buttons`);
    return Array.from({ length: Math.ceil(buttons.length / BUTTONS_PER_ROW) }, (_, row) => ({
      type: ComponentType.ActionRow,
      components: buttons
        .slice(row * BUTTONS_PER_ROW, (row + 1) * BUTTONS_PER_ROW)
        .map((spec) => button(spec, voice)),
    }));
  };

  const textInput = (action: string, field: ModalFieldDeclaration, voice: Voice) => ({
    type: ComponentType.Label,
    label: say(voice, `${moduleId}.components.${action}.fields.${field.id}`),
    component: {
      type: ComponentType.TextInput,
      custom_id: field.id,
      style: field.style === 'short' ? TextInputStyle.Short : TextInputStyle.Paragraph,
      required: field.required ?? false,
      min_length: field.minLength ?? 0,
      max_length: field.maxLength,
    },
  });

  return {
    message(spec, answered) {
      const voice = spec.gender === undefined ? answered : { ...answered, gender: spec.gender };
      const content = say(voice, spec.key, escapeParams(spec.params));
      if (content.length > MAX_CONTENT) throw new Error(`message ${spec.key} is over ${MAX_CONTENT} characters`);
      return { content, components: rows(spec.buttons ?? [], voice) };
    },
    modal(action, shortId, voice) {
      const declaration = declared(action, 'modal');
      return {
        custom_id: buildCustomId({ module: moduleId, action, shortId }),
        title: say(voice, `${moduleId}.components.${action}.title`),
        components: (declaration.fields ?? []).map((field) => textInput(action, field, voice)),
      };
    },
  };
}
