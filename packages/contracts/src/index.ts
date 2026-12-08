export const SUPPORTED_LOCALES = ['pt-BR', 'en'] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export {
  MAX_JOB_RETENTION_SECONDS,
  moduleManifestSchema,
  queueDeclarationSchema,
  queueOptionsSchema,
} from './module.js';
export type { ModuleManifest, QueueDeclaration, QueueOptions } from './module.js';
