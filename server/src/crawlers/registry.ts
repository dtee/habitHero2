import type { ProviderAdapter } from './types.js';
import { keybrAdapter } from './keybr.js';
import { khanAcademyAdapter } from './khan.js';
import { lichessAdapter } from './lichess.js';

export const providerAdapters: ProviderAdapter[] = [
  keybrAdapter,
  khanAcademyAdapter,
  lichessAdapter,
];

export function getAdapter(provider: string): ProviderAdapter | undefined {
  return providerAdapters.find((a) => a.provider === provider);
}
