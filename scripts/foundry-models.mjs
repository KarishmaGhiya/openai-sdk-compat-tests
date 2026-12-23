import { SecretClient } from '@azure/keyvault-secrets';
import { AzureCliCredential, getBearerTokenProvider } from '@azure/identity';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { foundryPublicConfigValues, validateVaultConfig, withKeyVaultConfig } from '../lib/azure-keyvault.mjs';
import { listFoundryDeployments, makeFoundryClient, renderFoundrySummary, runFoundryModels, validateFoundryConfig } from '../lib/foundry-models.mjs';
import { appendStepSummary, packageVersion, root, writeJSON } from '../lib/io.mjs';

export const reportPath = 'reports/foundry-models.json';
const previousPath = join(root, 'reports', 'foundry-previous', 'foundry-models.json');

export async function readPreviousReport(path = previousPath) {
  try {
    const report = JSON.parse(await readFile(path, 'utf8'));
    return report?.kind === 'foundry-models' && Array.isArray(report.models) ? report : undefined;
  } catch {
    return undefined;
  }
}

export async function main(raw, { env = process.env, SDK, fetch, credential, previous } = {}) {
  const config = validateFoundryConfig(JSON.parse(raw));
  SDK ??= await import('openai-current');
  const tokenProvider = config.auth === 'entra'
    ? getBearerTokenProvider(credential ?? new AzureCliCredential(), 'https://cognitiveservices.azure.com/.default')
    : undefined;
  const fetchOption = fetch ? { fetch } : {};
  // Without the list, the configured models still run, but new deployments are missed and the checkboxes are not synced.
  const deployments = await listFoundryDeployments(config, { tokenProvider, ...fetchOption }).catch((error) => {
    console.log(`::warning::Could not list Foundry deployments (${error.message}); testing only the configured models.`);
    return undefined;
  });
  const report = await runFoundryModels(config, {
    client: makeFoundryClient(SDK, config, { tokenProvider, ...fetchOption }), deployments,
    filter: env.FOUNDRY_MODELS ?? '', skip: env.FOUNDRY_SKIP_MODELS ?? '', previous: previous ?? await readPreviousReport(),
    sdkVersion: await packageVersion('openai-current'), runId: env.GITHUB_RUN_ID,
  });
  await writeJSON(reportPath, report);
  const summary = renderFoundrySummary(report);
  console.log(summary);
  await appendStepSummary(summary, env);
  for (const row of report.models) {
    if (row.since.regressed.length) console.log(`::warning::${row.model} regressed since the previous run: ${row.since.regressed.join(', ')}`);
  }
  // Gaps are findings; a run where nothing could be reached means the setup (auth, deployments, quota) is broken.
  const reached = report.models.some((row) => Object.values(row.cells).some((cell) => ['pass', 'gap', 'unknown'].includes(cell.status)));
  if (!reached) {
    console.error('Every Foundry probe was blocked. Check auth, deployments, and quota.');
    process.exitCode = 1;
  }
  return report;
}

if (import.meta.main) {
  try {
    await unlink(join(root, reportPath)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    const vaultURL = process.env.AZURE_KEYVAULT_URL;
    const secretName = process.env.FOUNDRY_COMPAT_SECRET_NAME || 'foundry-models-compat-config';
    validateVaultConfig(vaultURL, secretName);
    await withKeyVaultConfig({
      vaultURL, secretName, publicValues: foundryPublicConfigValues, validate: validateFoundryConfig,
      client: new SecretClient(vaultURL, new AzureCliCredential(), { retryOptions: { maxRetries: 0 } }),
      allowLive: process.env.ALLOW_LIVE_API === 'true',
      run: (raw) => main(raw),
      mask: (value) => {
        if (process.env.GITHUB_ACTIONS === 'true') {
          console.log(`::add-mask::${value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
        }
      },
    });
  } catch {
    console.error('Foundry models setup failed. Check Key Vault access, the foundry config, and network access. Details redacted.');
    process.exitCode = 1;
  }
}
