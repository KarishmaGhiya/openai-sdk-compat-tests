import { liveSuites, selectLiveMode, validateLiveConfig } from './azure-live.mjs';
import { companionCases } from './azure-companion-live.mjs';

const publicConfigValues = {
  azureAuth: new Set(['key', 'entra']),
  suites: [new Set(liveSuites)],
  responses: {
    mode: new Set(['selected', 'full']),
    azureApiMode: new Set(['v1', 'versioned', 'both']),
  },
  azureCompanion: {
    features: [new Set(Object.keys(companionCases))],
    tokenParameter: new Set(['max_tokens', 'max_completion_tokens']),
  },
};

export function validateVaultConfig(vaultURL, secretName) {
  let url;
  try { url = new URL(vaultURL); } catch { throw new Error('Set AZURE_KEYVAULT_URL to the vault HTTPS URL.'); }
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.vault\.azure\.net$/i.test(url.hostname) ||
    url.username || url.password || url.search || url.hash || url.port || !['', '/'].includes(url.pathname)) {
    throw new Error('Expected a public-cloud Azure Key Vault root URL.');
  }
  if (typeof secretName !== 'string' || !/^[a-zA-Z0-9-]{1,127}$/.test(secretName)) {
    throw new Error('Invalid AZURE_COMPAT_SECRET_NAME.');
  }
}

export function maskValues(value, mask, publicValues) {
  if (typeof value === 'string') {
    // `true` marks a field whose values are public labels, such as Foundry model names shown in the results table.
    if (value && publicValues !== true && !(publicValues instanceof Set && publicValues.has(value))) mask(value);
  } else if (Array.isArray(value)) {
    for (const item of value) maskValues(item, mask, Array.isArray(publicValues) ? publicValues[0] : undefined);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      maskValues(item, mask, Object.hasOwn(publicValues ?? {}, key) ? publicValues[key] : undefined);
    }
  }
}

export const foundryPublicConfigValues = {
  auth: new Set(['key', 'entra']),
  models: [{ family: true, model: true, deployment: true }],
};

export async function withKeyVaultConfig({
  vaultURL, secretName, client, run, mask, allowLive,
  publicValues = publicConfigValues, validate = (config) => validateLiveConfig(selectLiveMode(config)),
}) {
  if (allowLive !== true) throw new Error('Authorize paid live execution before reading credentials.');
  validateVaultConfig(vaultURL, secretName);
  const secret = await client.getSecret(secretName);
  if (typeof secret.value !== 'string' || !secret.value.trim()) throw new Error('Key Vault secret is empty.');
  mask(secret.value);
  let config;
  try { config = JSON.parse(secret.value); } catch { throw new Error('Invalid Key Vault JSON configuration; value redacted.'); }
  maskValues(config, mask, publicValues);
  validate(config);
  return run(secret.value);
}
