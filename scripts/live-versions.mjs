import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { compareVersions } from '../lib/io.mjs';
import { releasePair } from './release-watch.mjs';

const exact = /^\d+\.\d+\.\d+$/;

// Blank versions default to the last two releases: a blank baseline is the release before the comparison version.
export function comparisonPair(versions, latest, { baseline = '', current = '' } = {}) {
  baseline = baseline.trim();
  current = current.trim();
  for (const [label, version] of [['Baseline', baseline], ['Comparison', current]]) {
    if (!version) continue;
    if (!exact.test(version)) throw new Error(`${label} version must be an exact published version like 7.57.0, not ${JSON.stringify(version)}.`);
    if (!versions.includes(version)) throw new Error(`${label} version ${version} is not published on npm.`);
  }
  const resolvedCurrent = current || latest;
  const resolvedBaseline = baseline || releasePair(versions, resolvedCurrent).previous;
  if (compareVersions(resolvedBaseline, resolvedCurrent) >= 0) {
    throw new Error(`Baseline version ${resolvedBaseline} must be older than comparison version ${resolvedCurrent}.`);
  }
  return { baseline: resolvedBaseline, current: resolvedCurrent };
}

export async function main(env = process.env) {
  const registry = (env.NPM_REGISTRY ?? 'https://registry.npmjs.org').replace(/\/$/, '');
  const response = await fetch(`${registry}/openai`, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
  const packument = await response.json();
  const pair = comparisonPair(Object.keys(packument.versions ?? {}), packument['dist-tags']?.latest,
    { baseline: env.BASELINE_VERSION ?? '', current: env.CURRENT_VERSION ?? '' });
  console.log(`Comparing openai ${pair.baseline} (baseline) with openai ${pair.current}.`);
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `baseline=${pair.baseline}\ncurrent=${pair.current}\n`);
  return pair;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.log(`::error::${error.message}`); process.exitCode = 1; });
}
