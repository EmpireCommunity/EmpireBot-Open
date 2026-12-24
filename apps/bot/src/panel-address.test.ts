import { createTranslator, readCatalogs } from '@empirecommunity/bot-i18n';
import { describe, expect, it } from 'vitest';

import { catalogTrees } from './modules.js';
import { withPanelAddress } from './panel-address.js';

const translator = createTranslator(readCatalogs(catalogTrees), () => undefined);

describe('the address in the two-factor refusal', () => {
  // Between angle brackets Discord links it with no preview. Nothing escapes it, so a `_` stays as it is.
  const address = 'https://staff.example.invalid/the_staff';

  it.each(['en', 'pt-BR'])('is said in %s when PUBLIC_URL is set', (locale) => {
    const text = withPanelAddress(translator, address).translate(locale, 'errors.two_factor_required');

    expect(text).toContain(`<${address}>`);
    expect(text).not.toContain('{');
  });

  it('is that of the configuration, whatever a caller passes', () => {
    const text = withPanelAddress(translator, address).translate('en', 'errors.two_factor_required', {
      url: 'https://elsewhere.invalid',
    });

    expect(text).toContain(`<${address}>`);
    expect(text).not.toContain('elsewhere');
  });

  it('is left out without PUBLIC_URL, and no other text changes', () => {
    const plain = translator.translate('en', 'errors.two_factor_required');

    expect(withPanelAddress(translator, undefined).translate('en', 'errors.two_factor_required')).toBe(plain);
    expect(withPanelAddress(translator, 'https://x.invalid').translate('en', 'errors.failed', { ref: 'a' })).toBe(
      translator.translate('en', 'errors.failed', { ref: 'a' }),
    );
  });
});
