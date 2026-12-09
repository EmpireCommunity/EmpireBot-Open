import { createTranslator } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { createRenderer } from './render.js';

const texts = { items_one: '{{count}} item of {{who}}', items_other: '{{count}} items of {{who}}' };
const translator = createTranslator(new Map([['en', new Map([['lab', texts]])]]));

describe('a rendered message', () => {
  it('picks the plural form from the number and still escapes the text beside it', () => {
    const renderer = createRenderer(translator, 'lab', () => undefined);

    const { content } = renderer.message({ key: 'lab.items', params: { count: 1, who: '<@1>' } }, 'en');

    expect(content).toBe('1 item of \\<@1>');
  });
});
