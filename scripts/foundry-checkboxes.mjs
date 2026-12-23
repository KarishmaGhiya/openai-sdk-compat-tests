import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { root } from '../lib/io.mjs';
import { appInstallationToken, client, revokeInstallationToken } from './failure-issues.mjs';

export const workflowPath = '.github/workflows/foundry-models-parity.yml';
export const syncBranch = 'automation/foundry-model-checkboxes';
// GitHub allows 25 workflow_dispatch inputs; two are the SDK version and the paid-tests confirmation.
export const maxModelCheckboxes = 23;

const inputId = (name) => {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return /^[a-z_]/.test(id) ? id : `m-${id}`;
};

function modelInputs(text) {
  const inputs = YAML.parse(text).on.workflow_dispatch.inputs;
  return Object.entries(inputs).filter(([id, input]) => input.type === 'boolean' && id !== 'confirm_paid_tests');
}

// Rewrites the model checkboxes (everything after confirm_paid_tests) to match the deployed models. Existing
// checkboxes are kept verbatim (id, default, and any other keys); only new models get a fresh checked box.
export function syncCheckboxes(text, deployedModels) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const source = text.replace(/\r\n/g, '\n');
  const pattern = /(\n      confirm_paid_tests:\n(?: {8}.*\n)+)((?: {6}[\w-]+:\n(?: {8}.*\n)+)*)/;
  const match = pattern.exec(source);
  if (!match) throw new Error(`Could not find the model checkboxes in ${workflowPath}.`);
  const existing = new Map(modelInputs(source).map(([id, input]) => [String(input.description).trim(), id]));
  const blockOf = new Map(match[2].split(/(?=^ {6}[\w-]+:\n)/m).filter(Boolean).map((block) => [block.match(/^ {6}([\w-]+):/)[1], block]));
  const shown = deployedModels.slice(0, maxModelCheckboxes);
  const keep = (name) => (blockOf.has(existing.get(name)) ? existing.get(name) : undefined);
  const used = new Set(shown.map(keep).filter(Boolean));
  const blocks = shown.map((name) => {
    if (keep(name)) return blockOf.get(keep(name));
    let id = inputId(name);
    for (let n = 2; used.has(id); n++) id = `${inputId(name)}-${n}`;
    used.add(id);
    return `      ${id}:\n        description: ${name}\n        type: boolean\n        default: true\n`;
  });
  return source.replace(pattern, (_, confirm) => `${confirm}${blocks.join('')}`).replace(/\n/g, eol);
}

export function checkboxChanges(before, after) {
  const names = (text) => modelInputs(text).map(([, input]) => String(input.description).trim());
  const old = names(before);
  const now = names(after);
  return { added: now.filter((name) => !old.includes(name)), removed: old.filter((name) => !now.includes(name)) };
}

const list = (names) => names.map((name) => `\`${name}\``).join(', ') || 'none';

// Opens (or refreshes) one PR that updates the checkboxes on main; never pushes to main directly.
export async function openSyncPullRequest({ api, repo, deployedModels, base = 'main', log = console.log }) {
  const file = await api('GET', `repos/${repo}/contents/${workflowPath}?ref=${base}`);
  const current = Buffer.from(file.content, 'base64').toString('utf8');
  const updated = syncCheckboxes(current, deployedModels);
  if (updated === current) {
    log('The run form already has a checkbox for every deployed Foundry model.');
    return undefined;
  }
  const { added, removed } = checkboxChanges(current, updated);
  const { object } = await api('GET', `repos/${repo}/git/ref/heads/${base}`);
  try {
    await api('PATCH', `repos/${repo}/git/refs/heads/${syncBranch}`, { sha: object.sha, force: true });
  } catch (error) {
    if (![404, 422].includes(error.status)) throw error;
    await api('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${syncBranch}`, sha: object.sha });
  }
  await api('PUT', `repos/${repo}/contents/${workflowPath}`, {
    branch: syncBranch, sha: file.sha, content: Buffer.from(updated).toString('base64'),
    message: `Sync Foundry model checkboxes with deployed models\n\nAdded: ${added.join(', ') || 'none'}. Removed: ${removed.join(', ') || 'none'}.\n\n` +
      'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>\nCopilot-Session: 8cbbdf72-c396-463b-a821-2d6d9ec3454b',
  });
  const title = 'Sync Foundry model checkboxes with deployed models';
  const body = `The Foundry models parity run found deployments that differ from the run form's checkboxes.\n\n` +
    `- **Added:** ${list(added)}\n- **Removed (no longer deployed):** ${list(removed)}\n\n` +
    'Runs with every box ticked already test every deployed model, including ones without a checkbox; merging this lets you pick the new models individually. ' +
    'Add a Foundry config entry for a new model to declare vision or reasoning as N/A.';
  const [owner] = repo.split('/');
  const [open] = await api('GET', `repos/${repo}/pulls?state=open&head=${owner}:${syncBranch}`);
  const pull = open
    ? await api('PATCH', `repos/${repo}/pulls/${open.number}`, { title, body })
    : await api('POST', `repos/${repo}/pulls`, { title, body, head: syncBranch, base });
  log(`Checkbox sync PR: ${pull.html_url} (added ${list(added)}; removed ${list(removed)}).`);
  return pull;
}

export async function main(env = process.env, { fetchImpl = fetch, log = console.log } = {}) {
  let report;
  try {
    report = JSON.parse(await readFile(join(root, 'reports', 'foundry-models.json'), 'utf8'));
  } catch {
    log('No Foundry results from this run; nothing to sync.');
    return undefined;
  }
  if (!Array.isArray(report.deployedModels) || !report.deployedModels.length) {
    log('The Foundry results list no deployed models; nothing to sync.');
    return undefined;
  }
  const local = await readFile(join(root, workflowPath), 'utf8');
  const { added, removed } = checkboxChanges(local, syncCheckboxes(local, report.deployedModels));
  if (!added.length && !removed.length) {
    log('The run form already has a checkbox for every deployed Foundry model.');
    return undefined;
  }
  if (!env.ISSUES_APP_CLIENT_ID || !env.ISSUES_APP_PRIVATE_KEY) {
    log(`::warning::Run form checkboxes are out of date (add ${list(added)}; remove ${list(removed)}), but the GitHub App credentials are unavailable to open a sync PR.`);
    return undefined;
  }
  const repo = env.GITHUB_REPOSITORY;
  const token = await appInstallationToken({
    clientId: env.ISSUES_APP_CLIENT_ID, privateKey: env.ISSUES_APP_PRIVATE_KEY, repos: { self: repo }, fetchImpl,
    permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
  });
  try {
    return await openSyncPullRequest({ api: client(token, fetchImpl), repo, deployedModels: report.deployedModels, log });
  } finally {
    await revokeInstallationToken(token, fetchImpl);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.log(`::warning::Could not open the Foundry checkbox sync PR: ${error.message}. If the App lacks access, grant it Contents, Pull requests, and Workflows write on this repository.`);
  });
}
