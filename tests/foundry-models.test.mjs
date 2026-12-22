import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as SDK from 'openai-current';
import {
  checkedFoundryModels, compareWithPrevious, foundryFeatures, fullParity, probeFoundryModel, renderFoundrySummary,
  runFoundryModels, selectFoundryModels, solidPng, validateFoundryConfig,
} from '../lib/foundry-models.mjs';
import { foundryPublicConfigValues, maskValues } from '../lib/azure-keyvault.mjs';
import { main } from '../scripts/foundry-models.mjs';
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
  await assert.rejects(runFoundryModels(validateFoundryConfig(config()), { client: fakeClient(), filter: 'missing' }), /not in the Foundry config/);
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
  const fetch = async (url, init) => {
    requests.push({ url: String(url), key: new Headers(init.headers).get('api-key') ?? new Headers(init.headers).get('authorization') });
    return new Response(JSON.stringify({ error: { message: `Unsupported parameter for full-model-deployment (${apiKey}).`, type: 'invalid_request_error' } }),
      { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const exitCode = process.exitCode;
  try {
    const report = await main(JSON.stringify(config()), { SDK, fetch, env: { GITHUB_STEP_SUMMARY: summaryFile }, previous: { kind: 'foundry-models', models: [] } });
    assert.equal(process.exitCode, exitCode, 'gaps are findings, not failures');
    assert.ok(requests.length >= foundryFeatures.length);
    assert.ok(requests.every((request) => request.url === 'https://foundrycompat-example.services.ai.azure.com/openai/v1/responses'));
    assert.ok(requests.every((request) => request.key?.includes(apiKey)));
    assert.ok(Object.values(report.models[0].cells).every((cell) => cell.status === 'gap'));
    const written = await readFile(summaryFile, 'utf8');
    const saved = await readFile(join(import.meta.dirname, '..', 'reports', 'foundry-models.json'), 'utf8');
    for (const text of [written, saved]) {
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes('foundrycompat-example'), false);
      assert.equal(text.includes('full-model-deployment'), false);
    }
    assert.match(written, /1 of 1 Foundry models fall short/);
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

test('workflow model checkboxes become a FOUNDRY_MODELS filter that every checkbox model satisfies', async () => {
  const workflow = YAML.parse(await readFile(join(import.meta.dirname, '..', '.github', 'workflows', 'foundry-models-parity.yml'), 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  const ids = Object.keys(inputs).filter((id) => id !== 'confirm_paid_tests');
  const values = (checked) => Object.fromEntries([['confirm_paid_tests', true], ...ids.map((id) => [id, checked.includes(id)])]);
  assert.equal(checkedFoundryModels(inputs, values(ids)), '', 'all checked runs every configured model, including ones without a checkbox');
  assert.equal(checkedFoundryModels(inputs, { ...values([ids[0]]), [ids[1]]: 'true' }), `${inputs[ids[0]].description},${inputs[ids[1]].description}`);
  assert.throws(() => checkedFoundryModels(inputs, values([])), /Select at least one model/);
  const filter = checkedFoundryModels(inputs, values(ids.slice(0, 2)));
  const configured = validateFoundryConfig(config(ids.map((id) => model(inputs[id].description))));
  assert.deepEqual(selectFoundryModels(configured, filter).map((row) => row.model), filter.split(','));
  assert.throws(() => selectFoundryModels(validateFoundryConfig(config([model('other')])), filter), new RegExp(`not in the Foundry config: ${inputs[ids[0]].description.replace(/\./g, '\\.')}`));
});