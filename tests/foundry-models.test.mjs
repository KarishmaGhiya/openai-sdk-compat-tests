import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as SDK from 'openai-current';
import {
  compareWithPrevious, foundryFeatures, fullParity, inferFamily, listFoundryDeployments, mergeFoundryModels, probeFoundryModel,
  renderFoundrySummary, runFoundryModels, selectFoundryModels, solidPng, checkedFoundryModels, validateFoundryConfig,
} from '../lib/foundry-models.mjs';
import { foundryPublicConfigValues, maskValues } from '../lib/azure-keyvault.mjs';
import { main } from '../scripts/foundry-models.mjs';
import { checkboxChanges, maxModelCheckboxes, openSyncPullRequest, syncBranch, syncCheckboxes } from '../scripts/foundry-checkboxes.mjs';
import YAML from 'yaml';

const apiKey = 'foundry-key-should-never-appear';
const endpoint = 'https://foundrycompat-example.services.ai.azure.com/';
const model = (name, extra = {}) => ({ family: 'Example', model: name, deployment: `${name}-deployment`, vision: true, reasoning: true, ...extra });
const config = (models = [model('full-model')]) => ({ endpoint, apiKey, models });

class ServiceError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.error = { message, ...(code ? { code } : {}) };
  }
}

// A model that implements every probed behavior; `overrides` swaps in a failure for one feature.
function fakeClient(overrides = {}) {
  const calls = [];
  let cacheCalls = 0;
  const feature = (body) => {
    if (body.stream) return 'streaming';
    if (body.prompt_cache_key) return 'cache';
    if (body.parallel_tool_calls) return 'parallel-tools';
    if (body.tools) return 'tool-call';
    if (body.text?.format) return 'strict-json';
    if (body.reasoning) return 'reasoning';
    return 'vision';
  };
  const answers = {
    streaming: () => (async function* events() {
      yield { type: 'response.created' };
      yield { type: 'response.output_text.delta', delta: 'compatibility' };
      yield { type: 'response.completed', response: { output_text: 'compatibility', output: [{ type: 'message' }] } };
    })(),
    'tool-call': (body) => ({ output: [{ type: 'function_call', call_id: 'c1', name: body.tool_choice.name, arguments: '{"city":"Paris"}' }] }),
    cache: () => ({ usage: { input_tokens_details: { cached_tokens: cacheCalls++ ? 1280 : 0 } } }),
    'parallel-tools': () => ({ output: ['get_weather', 'get_time'].map((name, index) => ({ type: 'function_call', call_id: `c${index}`, name, arguments: '{"city":"Paris"}' })) }),
    vision: () => ({ output_text: 'Red' }),
    'strict-json': () => ({ output_text: '{"value":7}' }),
    reasoning: () => ({ output_text: '95', output: [{ type: 'reasoning' }], usage: { output_tokens_details: { reasoning_tokens: 40 } } }),
  };
  return {
    calls,
    responses: {
      async create(body) {
        calls.push(body);
        const id = feature(body);
        return (overrides[id] ?? answers[id])(body);
      },
    },
  };
}

test('Foundry config requires a Foundry endpoint, credentials, and declared vision/reasoning support per model', async () => {
  const example = validateFoundryConfig(JSON.parse(await readFile(join(import.meta.dirname, '..', 'compat', 'foundry-models.example.json'), 'utf8')));
  assert.equal(example.models.length, 15);
  assert.equal(validateFoundryConfig(config()).auth, 'key');
  assert.throws(() => validateFoundryConfig({ ...config(), endpoint: 'https://example.com/' }), /Foundry/);
  assert.throws(() => validateFoundryConfig({ ...config(), apiKey: '' }), /API key/);
  assert.throws(() => validateFoundryConfig({ ...config(), auth: 'entra' }), /Entra/);
  assert.doesNotThrow(() => validateFoundryConfig({ endpoint, auth: 'entra', models: [model('a')] }));
  assert.throws(() => validateFoundryConfig(config([{ ...model('a'), vision: undefined }])), /vision/);
  assert.throws(() => validateFoundryConfig(config([model('a'), model('a')])), /distinct/);
});

test('a model with full Responses support passes every column and has full parity', async () => {
  const client = fakeClient();
  const row = await probeFoundryModel(client, model('full-model'));
  assert.deepEqual(Object.fromEntries(Object.entries(row.cells).map(([id, cell]) => [id, cell.status])),
    Object.fromEntries(foundryFeatures.map(({ id }) => [id, 'pass'])));
  assert.equal(row.fullParity, true);
  assert.ok(client.calls.every((body) => body.model === 'full-model-deployment' && body.store === false));
  const image = client.calls.find((body) => Array.isArray(body.input) && body.input[0].content?.[1]?.type === 'input_image');
  assert.match(image.input[0].content[1].image_url, /^data:image\/png;base64,/);
});

test('declared capabilities give N/A and – cells without calling the model, and do not count against parity', async () => {
  const client = fakeClient();
  const row = await probeFoundryModel(client, model('text-only', { vision: false, reasoning: false }));
  assert.equal(row.cells.vision.status, 'not-supported');
  assert.equal(row.cells.reasoning.status, 'not-applicable');
  assert.equal(row.fullParity, true);
  assert.equal(client.calls.some((body) => body.reasoning), false);
});

test('service rejections are redacted gaps; access, quota, and missing deployments are blocked; unreported caching is unknown', async () => {
  const row = await probeFoundryModel(fakeClient({
    'parallel-tools': () => { throw new ServiceError(400, `Unsupported parameter: 'parallel_tool_calls' for full-model-deployment with key ${apiKey}.`); },
    'strict-json': () => ({ output_text: '{"value":"seven"}' }),
    vision: () => { throw new ServiceError(429, 'Rate limit exceeded.'); },
    'tool-call': () => { throw new ServiceError(404, 'The API deployment for this resource does not exist.', 'DeploymentNotFound'); },
    streaming: () => { throw new ServiceError(401, 'Access denied.'); },
    cache: () => ({ usage: {} }),
  }), model('full-model'), { secrets: [apiKey] });
  assert.equal(row.cells['parallel-tools'].status, 'gap');
  assert.equal(row.cells['parallel-tools'].httpStatus, 400);
  assert.match(row.cells['parallel-tools'].detail, /Unsupported parameter/);
  assert.equal(row.cells['strict-json'].status, 'gap');
  assert.deepEqual([row.cells.vision.status, row.cells.vision.reason], ['blocked', 'rate limited or out of quota']);
  assert.deepEqual([row.cells['tool-call'].status, row.cells['tool-call'].reason], ['blocked', 'deployment not found']);
  assert.deepEqual([row.cells.streaming.status, row.cells.streaming.reason], ['blocked', 'access denied']);
  assert.equal(row.cells.cache.status, 'unknown');
  assert.equal(row.fullParity, false);
  const text = JSON.stringify(row);
  assert.equal(text.includes(apiKey), false);
  assert.equal(text.includes('full-model-deployment'), false);
});

test('cache is a gap when usage reports zero cached tokens on every repeat', async () => {
  const row = await probeFoundryModel(fakeClient({ cache: () => ({ usage: { input_tokens_details: { cached_tokens: 0 } } }) }), model('m'));
  assert.equal(row.cells.cache.status, 'gap');
});

test('the Since column counts fixes and regressions against the previous run and marks new models', () => {
  const pass = (ids) => Object.fromEntries(foundryFeatures.map(({ id }) => [id, { status: ids.includes(id) ? 'pass' : 'gap' }]));
  const rows = [
    { family: 'A', model: 'improved', cells: pass(['streaming', 'cache', 'vision']), fullParity: false },
    { family: 'A', model: 'steady', cells: pass(['streaming']), fullParity: false },
    { family: 'B', model: 'regressed', cells: pass([]), fullParity: false },
    { family: 'B', model: 'brand-new', cells: pass([]), fullParity: false },
  ];
  const previous = { models: [
    { model: 'improved', cells: pass(['streaming']) },
    { model: 'steady', cells: pass(['streaming']) },
    { model: 'regressed', cells: pass(['tool-call']) },
  ] };
  const [improved, steady, regressed, fresh] = compareWithPrevious(rows, previous);
  assert.deepEqual(improved.since, { new: false, fixed: ['cache', 'vision'], regressed: [] });
  assert.deepEqual(steady.since, { new: false, fixed: [], regressed: [] });
  assert.deepEqual(regressed.since, { new: false, fixed: [], regressed: ['tool-call'] });
  assert.equal(fresh.since.new, true);
  assert.equal(fullParity({ vision: { status: 'not-supported' } }), false, 'a row with nothing applicable is not parity');
});

test('the summary renders the parity table grouped by provider with the image legend', async () => {
  const previous = { kind: 'foundry-models', generatedAt: '2026-08-03T12:00:00Z', models: [
    { model: 'gpt-oss-120b', cells: { cache: { status: 'gap' } } },
  ] };
  const report = await runFoundryModels(validateFoundryConfig(config([
    model('grok-4-20-reasoning', { family: 'xAI' }),
    model('gpt-oss-120b', { family: 'gpt-oss', vision: false }),
    model('Kimi-K2.6', { family: 'Kimi' }),
  ])), {
    client: fakeClient({ 'strict-json': () => ({ output_text: 'not json' }) }), previous, sdkVersion: '7.45.1',
    filter: 'gpt-oss-120b, grok-4-20-reasoning',
  });
  assert.deepEqual(report.models.map((row) => row.model), ['grok-4-20-reasoning', 'gpt-oss-120b']);
  const summary = renderFoundrySummary(report);
  assert.match(summary, /^## 2 of 2 Foundry models fall short of OpenAI parity/);
  assert.match(summary, /\| Full parity \| Since Aug 3 \|/);
  assert.match(summary, /\| \*\*xAI\*\* \| grok-4-20-reasoning \| 🟢 \| 🟢 \| 🟢 \| 🟢 \| 🟢 \| 🟠 \| 🟢 \| ❌ No \| New \|/);
  assert.match(summary, /\| \*\*gpt-oss\*\* \| gpt-oss-120b \| 🟢 \| 🟢 \| 🔵 \| 🟢 \| N\/A \| 🟠 \| 🟢 \| ❌ No \| \+1 \|/);
  assert.match(summary, /🔵 Fixed since Aug 3/);
  assert.match(summary, /Why each cell is not a pass/);
  assert.match(summary, /^- \*\*Strict JSON\*\* \(grok-4-20-reasoning and gpt-oss-120b\): Output was not valid JSON despite the strict json_schema format\.$/m);
  await assert.rejects(runFoundryModels(validateFoundryConfig(config()), { client: fakeClient(), filter: 'missing' }), /not deployed: missing/);
});

test('the summary explains each shortfall in plain language and flags regressions as possibly intermittent', async () => {
  const previous = { generatedAt: '2026-12-01T00:00:00Z', models: [
    { model: 'Kimi-K2.7-Code', cells: Object.fromEntries(foundryFeatures.map(({ id }) => [id, { status: 'pass' }])) },
  ] };
  const effort = () => { throw new ServiceError(400, 'Unsupported parameter: reasoning.effort is not supported with this model.'); };
  const parallel = () => ({ output: [{ type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"Paris"}' }] });
  const report = await runFoundryModels(validateFoundryConfig(config([
    model('DeepSeek-V4-Pro', { family: 'DeepSeek' }), model('Kimi-K2.7-Code', { family: 'Kimi' }),
  ])), { client: fakeClient({ reasoning: effort, 'parallel-tools': parallel }), previous, sdkVersion: '7.45.1' });
  const summary = renderFoundrySummary(report);
  assert.match(summary, /^### Why models fall short$/m);
  assert.match(summary, /^- \*\*Reasoning\*\* \(DeepSeek-V4-Pro\): HTTP 400: "Unsupported parameter: reasoning\.effort is not supported with this model\."$/m);
  assert.match(summary, /^- \*\*Reasoning\*\* \(Kimi-K2\.7-Code\): HTTP 400: "Unsupported parameter: reasoning\.effort is not supported with this model\." It passed in the previous run, so this may be intermittent\.$/m);
  assert.match(summary, /^- \*\*Parallel tools\*\* \(DeepSeek-V4-Pro\): Returned 1 function call \(get_weather\) instead of both get_weather and get_time\.$/m);
});

test('the summary keeps only the first line of a multi-line assertion diff', async () => {
  const report = await runFoundryModels(validateFoundryConfig(config([model('DeepSeek-V4-Pro', { family: 'DeepSeek' })])), {
    client: fakeClient({ 'strict-json': () => ({ output_text: '{}' }) }), sdkVersion: '7.82.0',
  });
  assert.match(report.models[0].cells['strict-json'].detail, /\n/, 'the probe detail is the multi-line assertion diff');
  const summary = renderFoundrySummary(report);
  assert.match(summary, /^- \*\*Strict JSON\*\* \(DeepSeek-V4-Pro\): JSON output did not match the strict schema answer \{"value":7\}\.$/m);
});

test('the generated vision image is a valid PNG', () => {
  const png = solidPng([220, 20, 20], 8);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 8);
});

test('Foundry model labels stay readable in logs while the endpoint and key are masked', () => {
  const masked = [];
  maskValues({ endpoint, apiKey, auth: 'key', models: [model('Kimi-K2.6', { family: 'Kimi' })] }, (value) => masked.push(value), foundryPublicConfigValues);
  assert.deepEqual(masked.sort(), [apiKey, endpoint].sort());
});

test('main calls the Foundry v1 Responses endpoint with the API key and writes a redacted report and summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'foundry-'));
  const summaryFile = join(dir, 'summary.md');
  const requests = [];
  const deploymentsList = { data: [
    { id: 'full-model-deployment', model: 'full-model', status: 'succeeded' },
    { id: 'gpt-new', model: 'gpt-new', status: 'succeeded' },
    { id: 'still-creating', model: 'still-creating', status: 'creating' },
  ] };
  const fetch = async (url, init) => {
    if (String(url).includes('/openai/deployments?')) {
      requests.push({ list: String(url), key: new Headers(init.headers).get('api-key') });
      return new Response(JSON.stringify(deploymentsList), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    requests.push({ url: String(url), key: new Headers(init.headers).get('api-key') ?? new Headers(init.headers).get('authorization') });
    return new Response(JSON.stringify({ error: { message: `Unsupported parameter for full-model-deployment (${apiKey}).`, type: 'invalid_request_error' } }),
      { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const exitCode = process.exitCode;
  try {
    const report = await main(JSON.stringify(config()), { SDK, fetch, env: { GITHUB_STEP_SUMMARY: summaryFile }, previous: { kind: 'foundry-models', models: [] } });
    assert.equal(process.exitCode, exitCode, 'gaps are findings, not failures');
    const [list, ...probes] = requests;
    assert.deepEqual(list, { list: 'https://foundrycompat-example.services.ai.azure.com/openai/deployments?api-version=2022-12-01', key: apiKey });
    assert.ok(probes.length >= 2 * foundryFeatures.length, 'the configured and the newly deployed model are both probed');
    assert.ok(probes.every((request) => request.url === 'https://foundrycompat-example.services.ai.azure.com/openai/v1/responses'));
    assert.ok(probes.every((request) => request.key?.includes(apiKey)));
    assert.deepEqual(report.deployedModels, ['full-model', 'gpt-new']);
    assert.equal(report.models[1].discovered, true);
    assert.ok(Object.values(report.models[0].cells).every((cell) => cell.status === 'gap'));
    const written = await readFile(summaryFile, 'utf8');
    const saved = await readFile(join(import.meta.dirname, '..', 'reports', 'foundry-models.json'), 'utf8');
    for (const text of [written, saved]) {
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes('foundrycompat-example'), false);
      assert.equal(text.includes('full-model-deployment'), false);
    }
    assert.match(written, /2 of 2 Foundry models fall short/);
    assert.match(written, /Newly deployed.*gpt-new/);
  } finally {
    process.exitCode = exitCode;
    await rm(dir, { recursive: true, force: true });
  }
});

test('main fails the run when every probe is blocked, since that means setup is broken', async () => {
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'Access denied.' } }), { status: 403, headers: { 'content-type': 'application/json' } });
  const exitCode = process.exitCode;
  try {
    await main(JSON.stringify(config()), { SDK, fetch, env: {}, previous: { kind: 'foundry-models', models: [] } });
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = exitCode;
  }
});

test('deployments are listed from the data plane with the resource key or an Entra token, keeping only ready ones', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([String(url), Object.fromEntries(new Headers(init.headers))]);
    return Response.json({ data: [
      { id: 'gpt-6-luna', model: 'gpt-6-luna', status: 'succeeded' },
      { id: 'DeepSeek-V4.1-Flash-1017', model: 'DeepSeek-V4.1-Flash', status: 'succeeded' },
      { id: 'creating', model: 'creating', status: 'creating' },
      { id: 'bad/name', model: 'bad', status: 'succeeded' },
    ] });
  };
  assert.deepEqual(await listFoundryDeployments(validateFoundryConfig({ endpoint, apiKey }), { fetch }), [
    { deployment: 'gpt-6-luna', model: 'gpt-6-luna' }, { deployment: 'DeepSeek-V4.1-Flash-1017', model: 'DeepSeek-V4.1-Flash' },
  ]);
  assert.deepEqual(seen[0], [`${endpoint}openai/deployments?api-version=2022-12-01`, { 'api-key': apiKey }]);
  await listFoundryDeployments(validateFoundryConfig({ endpoint, auth: 'entra' }), { fetch, tokenProvider: async () => 'tok' });
  assert.deepEqual(seen[1][1], { authorization: 'Bearer tok' });
  await assert.rejects(listFoundryDeployments(validateFoundryConfig({ endpoint, apiKey }), { fetch: async () => new Response('', { status: 401 }) }), /HTTP 401/);
});

test('every deployment runs: config entries match by deployment, new ones probe all features, missing ones are reported', () => {
  const configured = [
    model('DeepSeek-V4.1-Flash', { family: 'DeepSeek', deployment: 'DeepSeek-V4.1-Flash-1017', vision: false }),
    model('Kimi-K3.1-Pro', { family: 'Moonshot AI' }),
    model('retired', { family: 'DeepSeek' }),
  ];
  const { models, undeployed } = mergeFoundryModels(configured, [
    { deployment: 'openai--gpt-oss-120b', model: 'gpt-oss-120b' }, { deployment: 'DeepSeek-V4.1-Flash-1017', model: 'DeepSeek-V4.1-Flash' },
    { deployment: 'Kimi-K3.1-Pro-deployment', model: 'Kimi-K3.1-Pro' }, { deployment: 'gpt-6-luna', model: 'gpt-6-luna' },
    { deployment: 'DeepSeek-R2', model: 'DeepSeek-R2' },
  ]);
  assert.deepEqual(models.map((row) => [row.family, row.model, row.vision, Boolean(row.discovered)]), [
    ['DeepSeek', 'DeepSeek-V4.1-Flash', false, false], ['DeepSeek', 'DeepSeek-R2', true, true],
    ['Moonshot AI', 'Kimi-K3.1-Pro', true, false], ['OpenAI', 'gpt-6-luna', true, true], ['OpenAI', 'openai--gpt-oss-120b', true, true],
  ]);
  assert.deepEqual(undeployed, ['retired']);
  assert.equal(inferFamily('some-new-model'), 'Other');
});

test('ticked checkboxes are an allow list; with every box ticked, all deployed models run, including ones without a box', async () => {
  const workflow = YAML.parse(await readFile(join(import.meta.dirname, '..', '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  const ids = Object.keys(inputs).filter((id) => inputs[id].type === 'boolean' && id !== 'confirm_paid_tests');
  assert.equal(inputs.sdk_version.type, 'string', 'the version input is not a model checkbox');
  const values = (checked) => Object.fromEntries([['confirm_paid_tests', true], ...ids.map((id) => [id, checked.includes(id)])]);
  assert.equal(checkedFoundryModels(inputs, values(ids)), '');
  const only = checkedFoundryModels(inputs, { ...values([ids[0]]), [ids[1]]: 'true' });
  assert.equal(only, `${inputs[ids[0]].description},${inputs[ids[1]].description}`);
  assert.throws(() => checkedFoundryModels(inputs, values([])), /Select at least one model/);
  const deployed = [...ids.map((id) => model(inputs[id].description)), model('brand-new')];
  assert.deepEqual(selectFoundryModels(deployed, '').map((row) => row.model), deployed.map((row) => row.model));
  assert.deepEqual(selectFoundryModels(deployed, only).map((row) => row.model), only.split(','));
  assert.throws(() => selectFoundryModels(deployed, 'retired-model'), /not deployed: retired-model/);
});

const formWith = (...boxes) => [
  'on:', '  workflow_dispatch:', '    inputs:', '      sdk_version:', '        description: Version', '        type: string', "        default: ''", '      confirm_paid_tests:', '        description: Paid?', '        type: boolean', '        required: true', '        default: false',
  ...boxes.flatMap(([id, name]) => [`      ${id}:`, `        description: ${name}`, '        type: boolean', '        default: true']),
  '', 'jobs: {}', '',
].join('\n');

test('checkbox sync adds deployed models, drops retired ones, keeps ids and line endings, and caps the form', () => {
  const form = formWith(['grok', 'grok-4-20-reasoning'], ['deepseek-v4-1-flash', 'DeepSeek-V4.1-Flash'], ['retired', 'Retired-1']);
  const synced = syncCheckboxes(form, ['grok-4-20-reasoning', 'DeepSeek-V4.1-Flash', 'gpt-6-luna', 'openai--gpt-oss-120b', '4o-mini']);
  const inputs = YAML.parse(synced).on.workflow_dispatch.inputs;
  assert.deepEqual(Object.entries(inputs).map(([id, input]) => [id, input.description]), [
    ['sdk_version', 'Version'], ['confirm_paid_tests', 'Paid?'], ['grok', 'grok-4-20-reasoning'], ['deepseek-v4-1-flash', 'DeepSeek-V4.1-Flash'],
    ['gpt-6-luna', 'gpt-6-luna'], ['openai-gpt-oss-120b', 'openai--gpt-oss-120b'], ['m-4o-mini', '4o-mini'],
  ]);
  assert.ok(synced.endsWith('\njobs: {}\n'));
  assert.deepEqual(checkboxChanges(form, synced), { added: ['gpt-6-luna', 'openai--gpt-oss-120b', '4o-mini'], removed: ['Retired-1'] });
  assert.equal(syncCheckboxes(synced, ['grok-4-20-reasoning', 'DeepSeek-V4.1-Flash', 'gpt-6-luna', 'openai--gpt-oss-120b', '4o-mini']), synced);
  const crlf = form.replace(/\n/g, '\r\n');
  assert.equal(syncCheckboxes(crlf, ['grok-4-20-reasoning', 'DeepSeek-V4.1-Flash', 'Retired-1']), crlf);
  const many = Array.from({ length: 30 }, (_, index) => `model-${index}`);
  assert.equal(Object.keys(YAML.parse(syncCheckboxes(form, many)).on.workflow_dispatch.inputs).length, maxModelCheckboxes + 2, 'GitHub allows 25 inputs');
  assert.deepEqual(Object.keys(YAML.parse(syncCheckboxes(form, ['a.b', 'a-b'])).on.workflow_dispatch.inputs).slice(2), ['a-b', 'a-b-2']);
  const off = formWith(['grok', 'grok-4-20-reasoning']).replace('default: true', 'default: false');
  const kept = YAML.parse(syncCheckboxes(off, ['Grok', 'grok-4-20-reasoning'])).on.workflow_dispatch.inputs;
  assert.deepEqual([kept.grok.default, kept['grok-2'].description], [false, 'Grok'], 'existing boxes keep their default and id');
});

test('checkbox sync opens one PR from a branch reset to main, and refreshes it on later runs', async () => {
  const form = formWith(['grok', 'grok-4-20-reasoning']);
  const calls = [];
  let openPulls = [];
  const api = async (method, path, body) => {
    calls.push([method, path.split('?')[0], body]);
    if (method === 'GET' && path.startsWith('repos/o/r/contents/')) return { sha: 'blob1', content: Buffer.from(form).toString('base64') };
    if (method === 'GET' && path.startsWith('repos/o/r/git/ref/')) return { object: { sha: 'main1' } };
    if (method === 'PATCH' && path.includes('/git/refs/')) throw Object.assign(new Error('missing'), { status: 422 });
    if (method === 'GET' && path.startsWith('repos/o/r/pulls')) return openPulls;
    return { number: 7, html_url: 'https://github.com/o/r/pull/7' };
  };
  const log = () => {};
  await openSyncPullRequest({ api, repo: 'o/r', deployedModels: ['grok-4-20-reasoning', 'gpt-6-luna'], log });
  const byCall = (method, path) => calls.find(([m, p]) => m === method && p.includes(path));
  assert.deepEqual(byCall('POST', 'git/refs')[2], { ref: `refs/heads/${syncBranch}`, sha: 'main1' });
  const put = byCall('PUT', 'contents/');
  assert.equal(put[2].branch, syncBranch);
  assert.match(Buffer.from(put[2].content, 'base64').toString(), /description: gpt-6-luna/);
  assert.match(put[2].message, /Co-authored-by: Copilot/);
  assert.deepEqual([byCall('POST', 'pulls')[2].head, byCall('POST', 'pulls')[2].base], [syncBranch, 'main']);
  assert.match(byCall('POST', 'pulls')[2].body, /\*\*Added:\*\* `gpt-6-luna`/);
  calls.length = 0;
  openPulls = [{ number: 7 }];
  await openSyncPullRequest({ api, repo: 'o/r', deployedModels: ['gpt-6-luna'], log });
  assert.ok(byCall('PATCH', 'pulls/7'));
  assert.equal(byCall('POST', 'pulls'), undefined);
  calls.length = 0;
  assert.equal(await openSyncPullRequest({ api, repo: 'o/r', deployedModels: ['grok-4-20-reasoning'], log }), undefined);
  assert.equal(calls.some(([method]) => method !== 'GET'), false, 'nothing is written when the form already matches');
});