import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { root } from '../lib/io.mjs';
import { liveStepName } from '../scripts/responses-summary.mjs';
import { releasePair } from '../scripts/release-watch.mjs';
import { comparisonPair } from '../scripts/live-versions.mjs';

for (const name of ['ci.yml', 'releases.yml', 'azure-compat-live.yml', 'foundry-models-parity.yml', 'sdk-release-watch.yml']) {
  test(`${name} is valid GitHub Actions YAML with resolvable job prerequisites and pinned actions`, async () => {
    const document = YAML.parseDocument(await readFile(join(root, '.github', 'workflows', name), 'utf8'), { uniqueKeys: true });
    assert.deepEqual(document.errors, []);
    const workflow = document.toJS();
    assert.ok(workflow.on);
    assert.ok(Object.keys(workflow.jobs).length);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      for (const prerequisite of [job.needs ?? []].flat()) {
        assert.ok(prerequisite in workflow.jobs, `${id} depends on nonexistent ${prerequisite}`);
      }

      for (const step of job.steps) {
        assert.ok(Boolean(step.run) !== Boolean(step.uses), `${id}: step must have either run or uses`);
        if (step.uses) assert.match(step.uses, /^[\w/-]+@[a-f0-9]{40}$/, `${id}: action must be immutable`);
      }
    }
  });
}

test('CI and Foundry parity install the newest openai release over the locked openai-current', async () => {
  // The checkbox sync job never loads the SDK, so it keeps the locked install.
  for (const [name, skip] of [['ci.yml', []], ['foundry-models-parity.yml', ['sync-checkboxes']]]) {
    const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', name), 'utf8'));
    for (const [id, job] of Object.entries(workflow.jobs).filter(([id]) => !skip.includes(id))) {
      const steps = job.steps.map((step) => step.run ?? '');
      const ci = steps.findIndex((run) => run.startsWith('npm ci'));
      const latest = steps.findIndex((run) => /openai-current@npm:openai@(latest|\$version")/.test(run));
      assert.ok(ci >= 0 && latest === ci + 1, `${name} ${id}: install openai@latest right after npm ci`);
      assert.match(steps[latest], /--no-save/);
    }
  }
});
test('Azure live workflow is main-only, manual, environment-gated, and authenticates without client secrets', async () => {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'azure-compat-live.yml'), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const job = workflow.jobs.live;
  assert.equal(job.environment, 'openai-live');
  assert.equal(job.permissions['id-token'], 'write');
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(job.if, /inputs\.confirm_paid_tests == true/);
  const login = job.steps.find((step) => step.uses?.startsWith('azure/login@'));
  assert.ok(login);
  assert.equal(login.with.creds, undefined);
  assert.equal(login.with['client-secret'], undefined);
  const artifact = job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === 'azure-live-results');
  assert.equal(artifact.with.path, 'reports/azure-live.json');
  assert.equal(job.steps.some((step) => /^npm run (test:azure|test:responses|responses:report)$/.test(step.run ?? '')), false, 'offline contracts run in CI, not in the live comparison');
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ['confirm_paid_tests', 'baseline_version', 'current_version'], 'only Responses core questions are asked');
  const live = job.steps.find((step) => step.run === 'npm run test:azure:keyvault');
  assert.equal(live.env.AZURE_COMPAT_MODE, 'responses-core');
  assert.equal(live.env.RESPONSES_LIVE_FEATURES, undefined, 'every run covers all nine methods');
  assert.equal(JSON.stringify(workflow).includes('foundry'), false, 'Foundry parity has its own workflow');
  assert.equal(job.permissions['actions'], 'read');
  const logs = job.steps.find((step) => step.name === 'Locate live test logs');
  assert.equal(logs.if, undefined);
  assert.match(logs.run, /GITHUB_RUN_ATTEMPT/);
  assert.ok(logs.run.includes(live.name));
  assert.match(logs.run, /RESPONSES_LIVE_LOG_URL=/);
  assert.equal(live.env.COMPAT_SUMMARY_DEFERRED, 'true');
  const summary = workflow.jobs.summary;
  assert.equal(summary.needs, 'live');
  assert.match(summary.if, /needs\.live\.result != 'skipped'/);

  assert.equal(summary.steps.some((step) => step.with?.name === 'sdk-compatibility-details'), false, 'responses-core summaries show only the live matrix');
  assert.deepEqual(summary.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
  assert.equal(summary.environment, 'compat-issues', 'summary job must use the issue-token environment, not live secrets');
  const summaryLogin = summary.steps.find((step) => step.uses?.startsWith('azure/login@'));
  assert.equal(summaryLogin.with['allow-no-subscriptions'], true);
  assert.equal(summaryLogin['continue-on-error'], true, 'issue filing must never block the results table');
  const fileStep = summary.steps.find((step) => step.run?.includes('node scripts/responses-summary.mjs'));
  assert.match(fileStep.run, /az keyvault secret show/);
  assert.equal(JSON.stringify(summary).includes('secrets.'), false, 'no GitHub-stored secret is used');
  assert.equal(job.steps.find((step) => step.name === liveStepName)?.run, 'npm run test:azure:keyvault');
  assert.ok(summary.steps.some((step) => step.run?.includes('node scripts/responses-summary.mjs')));
});

test('Foundry models parity workflow asks only for paid approval and per-model checkboxes, all checked by default', async () => {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(inputs.confirm_paid_tests, { description: inputs.confirm_paid_tests.description, type: 'boolean', required: true, default: false });
  const models = Object.entries(inputs).filter(([id]) => !['confirm_paid_tests', 'sdk_version'].includes(id));
  assert.ok(models.length >= 1 && Object.keys(inputs).length <= 25, 'GitHub allows at most 25 inputs');
  for (const [id, input] of models) {
    assert.deepEqual([input.type, input.default], ['boolean', true], `${id} is a checkbox checked by default`);
    assert.match(input.description, /^[\w.-]+$/, `${id} description must be the exact model name`);
  }
  assert.equal(new Set(models.map(([, input]) => input.description)).size, models.length);
  const job = workflow.jobs.probe;
  assert.match(job.if, /github\.ref == 'refs\/heads\/main' && inputs\.confirm_paid_tests == true/);
  assert.equal(job.environment, 'openai-live');
  assert.equal(job.permissions['id-token'], 'write');
  const steps = job.steps;
  const select = steps.findIndex((step) => step.name === 'Resolve selected models');
  const previous = steps.findIndex((step) => step.name === 'Download previous Foundry results for the Since column');
  const probe = steps.findIndex((step) => step.run === 'npm run foundry:models');
  const upload = steps.findIndex((step) => step.with?.name === 'foundry-models-results');
  assert.ok(select >= 0 && select < previous && previous < probe && probe < upload);
  assert.equal(steps[select].env.WORKFLOW_INPUTS, '${{ toJSON(inputs) }}');
  assert.match(steps[select].run, /node scripts\/foundry-selection\.mjs/);
  assert.match(steps[select].run, /FOUNDRY_MODELS=/, 'ticked boxes are an allow list');
  for (const index of [select, previous]) assert.equal(steps[index].run.includes('${{'), false, 'inputs reach the shell only through env');
  assert.equal(steps[probe].env.ALLOW_LIVE_API, 'true');
  assert.match(steps[probe].env.FOUNDRY_COMPAT_SECRET_NAME, /foundry-models-compat-config/);
  assert.equal(steps[upload].with['retention-days'], 90);
  assert.equal(steps[upload].with.path, 'reports/foundry-models.json');
  assert.equal(JSON.stringify(workflow).includes('secrets.'), false, 'no GitHub-stored secret is used');
  const sync = workflow.jobs['sync-checkboxes'];
  assert.equal(sync.needs, 'probe');
  assert.match(sync.if, /needs\.probe\.result != 'skipped'/);
  assert.equal(sync.environment, 'compat-issues', 'only the App-key environment can open the sync PR; no Foundry secrets');
  assert.deepEqual(sync.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(sync.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false);
  assert.equal(sync.steps.find((step) => step.uses?.startsWith('actions/download-artifact@')).with.name, 'foundry-models-results');
  const syncLogin = sync.steps.find((step) => step.uses?.startsWith('azure/login@'));
  assert.equal(syncLogin['continue-on-error'], true, 'a missing App setup must never fail the run');
  const syncStep = sync.steps.find((step) => step.run?.includes('node scripts/foundry-checkboxes.mjs'));
  assert.match(syncStep.run, /az keyvault secret show/);
  assert.equal(syncStep.run.includes('${{'), false);
});

test('live workflow compares two resolved releases and names release-watcher runs separately', async () => {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'azure-compat-live.yml'), 'utf8'));
  const runName = workflow['run-name'];
  assert.match(runName, /github\.triggering_actor == 'github-actions\[bot\]' && 'New release' \|\| 'Responses core'/);
  assert.match(runName, /inputs\.baseline_version == '' && inputs\.current_version == '' && 'latest two openai releases'/);
  assert.match(runName, /format\('openai \{0\}', inputs\.baseline_version\) \|\| 'previous release'/);
  assert.match(runName, /format\('openai \{0\}', inputs\.current_version\) \|\| 'latest release'/);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.baseline_version.default, '');
  assert.equal(inputs.current_version.default, '');
  const steps = workflow.jobs.live.steps;
  const resolve = steps.findIndex((step) => step.run === 'node scripts/live-versions.mjs');
  const install = steps.findIndex((step) => step.name === 'Install the openai versions to compare');
  assert.ok(resolve >= 0 && resolve + 1 === install && install < steps.findIndex((step) => step.run === 'npm run test:azure:keyvault'));
  assert.equal(steps[resolve].id, 'versions');
  assert.equal(steps[resolve].env.BASELINE_VERSION, '${{ inputs.baseline_version }}');
  assert.equal(steps[resolve].env.CURRENT_VERSION, '${{ inputs.current_version }}');
  assert.equal(steps[install].env.BASELINE, '${{ steps.versions.outputs.baseline }}');
  assert.equal(steps[install].env.CURRENT, '${{ steps.versions.outputs.current }}');
  assert.equal(steps[install].run.includes('${{'), false, 'versions reach the shell only through env');
  assert.match(steps[install].run, /--no-save/);
  assert.match(steps[install].run, /"openai@npm:openai@\$BASELINE" "openai-current@npm:openai@\$CURRENT"/);
});

test('release watcher dispatches responses-core once per newest release pair', async () => {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'sdk-release-watch.yml'), 'utf8'));
  assert.ok(workflow.on.schedule);
  const job = workflow.jobs.dispatch;
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'write' });
  const run = job.steps.find((step) => step.run?.includes('gh workflow run')).run;
  assert.match(run, /azure-compat-live\.yml --ref main -f confirm_paid_tests=true \\/);
  assert.doesNotMatch(run, /-f mode=/, 'the Responses core workflow has no mode input');
  assert.match(run, /-f baseline_version="\$PREVIOUS" -f current_version="\$LATEST"/);
  assert.match(run, /title="openai \$PREVIOUS vs openai \$LATEST"/, 'matches the Responses core run title');
  assert.match(run, /endswith\(\\"\$title\\"\) or endswith\(\\"\$legacy\\"\)/, 'runs titled before the rename still count');
  assert.deepEqual(releasePair(['7.45.1', '7.57.0', '7.56.0', '7.58.0-beta.1', '7.9.0'], '7.57.0'),
    { previous: '7.56.0', latest: '7.57.0' });
  assert.throws(() => releasePair(['7.57.0'], '7.57.0'), /No stable release precedes/);
  assert.throws(() => releasePair(['7.56.0'], '7.58.0-beta.1'), /not a stable version/);
});

test('release watcher dispatches Foundry models parity once per newest release, with every deployed model', async () => {
  const watch = YAML.parse(await readFile(join(root, '.github', 'workflows', 'sdk-release-watch.yml'), 'utf8'));
  const step = watch.jobs.dispatch.steps.find((item) => item.run?.includes('gh workflow run foundry-models-parity.yml'));
  assert.ok(step);
  assert.match(step.run, /--ref main -f confirm_paid_tests=true -f sdk_version="\$LATEST"$/m);
  assert.doesNotMatch(step.run, /-f (?!confirm_paid_tests|sdk_version)/, 'no checkbox is passed, so all default to ticked');
  assert.match(step.run, /title="Foundry models parity: openai \$LATEST"/);
  assert.equal(step.run.includes('${{'), false, 'versions reach the shell only through env');
  const parity = YAML.parse(await readFile(join(root, '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  assert.equal(parity['run-name'], "Foundry models parity: ${{ inputs.sdk_version != '' && format('openai {0}', inputs.sdk_version) || 'openai latest' }}",
    'the watcher dedupes on this title');
  const inputs = parity.on.workflow_dispatch.inputs;
  assert.equal(inputs.sdk_version.type, 'string');
  assert.ok(Object.entries(inputs).filter(([id]) => !['sdk_version', 'confirm_paid_tests'].includes(id)).every(([, input]) => input.default === true));
  const install = parity.jobs.probe.steps.find((item) => item.env?.SDK_VERSION);
  assert.equal(install.env.SDK_VERSION, '${{ inputs.sdk_version }}');
  assert.equal(install.run.includes('${{'), false);
  assert.match(install.run, /\^\(latest\|/, 'the version is validated before npm sees it');
});

test('release discovery checks Responses offline before drafting updates and fails on unreviewed regressions', async () => {
  const workflow = YAML.parse(await readFile(join(root, '.github', 'workflows', 'releases.yml'), 'utf8'));
  const steps = workflow.jobs.discover.steps;
  const contracts = steps.find((step) => step.id === 'responses');
  assert.equal(contracts.run, 'npm run responses:versions');
  assert.equal(contracts.env.ALLOW_LIVE_API, undefined);
  assert.equal(contracts['continue-on-error'], true);
  assert.ok(steps.some((step) => step.if === "steps.responses.outcome == 'failure'" && step.run === 'exit 1'));
  const draft = steps.find((step) => step.run?.includes('gh pr create'));
  assert.ok(draft.run.includes('compat/responses-matrix.json'));
  assert.ok(draft.run.includes('compat/responses-live.template.json'));
});

test('live comparison defaults to the last two releases and fills in a blank version from the other', () => {
  const versions = ['7.3.0', '7.79.0', '7.80.0', '7.81.0-beta.1', '7.9.0'];
  assert.deepEqual(comparisonPair(versions, '7.80.0'), { baseline: '7.79.0', current: '7.80.0' });
  assert.deepEqual(comparisonPair(versions, '7.80.0', { current: '7.79.0' }), { baseline: '7.9.0', current: '7.79.0' });
  assert.deepEqual(comparisonPair(versions, '7.80.0', { baseline: ' 7.3.0 ' }), { baseline: '7.3.0', current: '7.80.0' });
  assert.deepEqual(comparisonPair(versions, '7.80.0', { baseline: '7.3.0', current: '7.9.0' }), { baseline: '7.3.0', current: '7.9.0' });
  assert.throws(() => comparisonPair(versions, '7.80.0', { current: '7.99.0' }), /7\.99\.0 is not published/);
  assert.throws(() => comparisonPair(versions, '7.80.0', { baseline: 'latest' }), /exact published version/);
  assert.throws(() => comparisonPair(versions, '7.80.0', { baseline: '7.80.0' }), /must be older/);
  assert.throws(() => comparisonPair(versions, '7.80.0', { baseline: '7.80.0', current: '7.79.0' }), /must be older/);
});