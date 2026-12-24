import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees } from './modules.js';
import { withPanelAddress } from './panel-address.js';

const translator = createTranslator(readCatalogs(catalogTrees), () => undefined);

describe('the address in the two-factor refusal', () => {
  it.each(['en', 'pt-BR'])('is said in %s when PUBLIC_URL is set', (locale) => {
    const text = withPanelAddress(translator, 'https://staff.example.invalid').translate(
      locale,
      'errors.two_factor_required',
    );

    expect(text).toContain('<https://staff.example.invalid>');
  });

  it('is left out without PUBLIC_URL, and no other text changes', () => {
    const plain = translator.translate('en', 'errors.two_factor_required');

    expect(withPanelAddress(translator, undefined).translate('en', 'errors.two_factor_required')).toBe(plain);
    expect(withPanelAddress(translator, 'https://x.invalid').translate('en', 'errors.failed', { ref: 'a' })).toBe(
      translator.translate('en', 'errors.failed', { ref: 'a' }),
    );
  });
});
