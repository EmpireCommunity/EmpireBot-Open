// A fixed list, as no manifest field may give these to Discord's administrators.
const SETUP_CAPABILITIES = new Set([
  'core.setup',
  'core.modules.manage',
  'core.permissions.manage',
  'core.panel.access',
]);

export const isSetupCapability = (capability: string): boolean => SETUP_CAPABILITIES.has(capability);
