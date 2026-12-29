/**
 * Provider configuration types stored in the D1 `providers` table.
 */

export type ProviderType = 'github';

export type ProviderStatus = 'active' | 'readonly' | 'draining' | 'archived';

/** Base provider configuration, as stored in D1. */
export interface ProviderConfig {
  id: string;
  type: ProviderType;
  name: string;         // Display name
  status: ProviderStatus;
  capacityLimitBytes: number;
  usedBytes: number;
  fileCount: number;
  // Provider-specific configuration stored as JSON in D1
  settings: Record<string, string>;
}