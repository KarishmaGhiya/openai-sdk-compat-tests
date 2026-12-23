import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { sanitizeServiceMessage, serviceRequestId } from './service-diagnostics.mjs';

// Responses API capabilities compared against OpenAI's documented behavior, one probe per column.
export const foundryFeatures = [
  { id: 'streaming', label: 'Streaming' },
  { id: 'tool-call', label: 'Tool call' },
  { id: 'cache', label: 'Cache' },
  { id: 'parallel-tools', label: 'Parallel tools' },
  { id: 'vision', label: 'Vision' },
  { id: 'strict-json', label: 'Strict JSON' },
  { id: 'reasoning', label: 'Reasoning' },
];

// pass/gap are probe outcomes; the rest explain why a cell is not a pass.
export const cellStatuses = ['pass', 'gap', 'unknown', 'blocked', 'not-supported', 'not-applicable'];
const notApplicable = new Set(['not-supported', 'not-applicable']);

export function validateFoundryConfig(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Foundry config must be an object.');
  let endpoint;
  try { endpoint = new URL(value.endpoint); } catch { throw new Error('Invalid Foundry endpoint.'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port ||
    !/^[a-z0-9-]+\.(services\.ai|openai|cognitiveservices)\.azure\.com$/i.test(endpoint.hostname) ||
    !['', '/'].includes(endpoint.pathname) || endpoint.search || endpoint.hash) {
    throw new Error('Use an HTTPS Foundry (AI Services) public-cloud resource root endpoint.');
  }
  const auth = value.auth ?? 'key';
  if (!['key', 'entra'].includes(auth)) throw new Error('Foundry auth must be key or entra.');
  if (auth === 'key' && (typeof value.apiKey !== 'string' || !value.apiKey.trim())) throw new Error('Missing Foundry API key.');
  if (auth === 'entra' && value.apiKey) throw new Error('Do not supply an API key in Entra mode.');
  // Models are discovered from the resource's deployments; listed models only override discovered defaults.
  const models = value.models ?? [];
  if (!Array.isArray(models)) throw new Error('Foundry models must be a list.');
  const names = new Set();
  for (const model of models) {
    for (const key of ['family', 'model', 'deployment']) {
      if (typeof model?.[key] !== 'string' || !/^[\w.() -]{1,80}$/.test(model[key])) throw new Error(`Each Foundry model needs a plain ${key}.`);
    }
    // Declared from the model card, so N/A and "–" cells are never guessed from a failed probe.
    for (const key of ['vision', 'reasoning']) {
      if (typeof model[key] !== 'boolean') throw new Error(`Declare ${key} as true or false for each Foundry model.`);
    }
    if (model.reference !== undefined && typeof model.reference !== 'boolean') throw new Error('reference must be a boolean.');
    if (names.has(model.model)) throw new Error('Foundry model names must be distinct.');
    names.add(model.model);
  }
  return { ...value, auth, models };
}

// The only data-plane route that lists every deployment (including serverless ones) with the resource's own key.
export const deploymentsApiVersion = '2022-12-01';
const plainName = /^[\w.() -]{1,80}$/;

export async function listFoundryDeployments(config, { tokenProvider, fetch = globalThis.fetch } = {}) {
  const headers = config.auth === 'entra' ? { authorization: `Bearer ${await tokenProvider()}` } : { 'api-key': config.apiKey };
  const response = await fetch(`${config.endpoint.replace(/\/$/, '')}/openai/deployments?api-version=${deploymentsApiVersion}`, { headers });
  if (!response.ok) throw new Error(`Listing Foundry deployments returned HTTP ${response.status}.`);
  const body = await response.json();
  return (body?.data ?? [])
    .filter((item) => item?.status === 'succeeded' && plainName.test(item.id ?? ''))
    .map((item) => ({ deployment: item.id, model: plainName.test(item.model ?? '') ? item.model : item.id }));
}

const familyPatterns = [
  [/^(gpt|o\d|openai|codex|sora|dall-e|whisper|tts|text-embedding)/i, 'OpenAI'],
  [/^grok/i, 'xAI'], [/^deepseek/i, 'DeepSeek'], [/^kimi/i, 'Moonshot AI'], [/^(mistral|ministral|codestral|pixtral)/i, 'Mistral AI'],
  [/^(mai|phi)/i, 'Microsoft'], [/^llama/i, 'Meta'], [/^(cohere|command|embed-)/i, 'Cohere'], [/^qwen/i, 'Qwen'], [/^claude/i, 'Anthropic'],
];

export function inferFamily(name) {
  return familyPatterns.find(([pattern]) => pattern.test(name))?.[1] ?? 'Other';
}

// Every deployment runs. Config entries (matched by deployment) supply the model name, family, and vision/reasoning;
// new deployments probe every feature until an entry declares otherwise. Rows stay grouped by family.
export function mergeFoundryModels(configured, deployments) {
  const byDeployment = new Map(configured.map((model) => [model.deployment, model]));
  const deployed = new Set(deployments.map((item) => item.deployment));
  const known = configured.filter((model) => deployed.has(model.deployment));
  const discovered = deployments
    .filter((item) => !byDeployment.has(item.deployment))
    .sort((a, b) => a.deployment.localeCompare(b.deployment))
    .map((item) => ({ family: inferFamily(item.model), model: item.deployment, deployment: item.deployment, vision: true, reasoning: true, discovered: true }));
  const all = [...known, ...discovered];
  const families = [...new Set(all.map((model) => model.family))];
  return {
    models: families.flatMap((family) => all.filter((model) => model.family === family)),
    undeployed: configured.filter((model) => !deployed.has(model.deployment)).map((model) => model.model),
  };
}

// The workflow's per-model checkboxes are an allow list. With every box ticked the filter is empty, so every deployed
// model runs, including new ones that have no checkbox yet; otherwise only the ticked models run.
export function checkedFoundryModels(inputs, values) {
  const boxes = Object.entries(inputs).filter(([id, input]) => input.type === 'boolean' && id !== 'confirm_paid_tests');
  const checked = boxes.filter(([id]) => values[id] === true || values[id] === 'true');
  if (boxes.length && !checked.length) throw new Error('Select at least one model.');
  if (checked.length === boxes.length) return '';
  return checked.map(([, input]) => String(input.description).trim()).join(',');
}

const nameList = (value) => value.split(',').map((entry) => entry.trim()).filter(Boolean);

export function selectFoundryModels(models, only = '') {
  const wanted = nameList(only);
  const unknown = wanted.filter((name) => !models.some((model) => model.model === name));
  if (unknown.length) throw new Error(`FOUNDRY_MODELS lists models that are not deployed: ${unknown.join(', ')}.`);
  const selected = models.filter((model) => !wanted.length || wanted.includes(model.model));
  if (!selected.length) throw new Error('No deployed Foundry models are selected.');
  return selected;
}

export function makeFoundryClient(SDK, config, { tokenProvider, fetch = globalThis.fetch } = {}) {
  return new SDK.default({
    baseURL: `${config.endpoint.replace(/\/$/, '')}/openai/v1`,
    apiKey: config.auth === 'entra' ? tokenProvider : config.apiKey,
    timeout: 120_000, maxRetries: 2, logLevel: 'off', fetch,
  });
}

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

// A solid-color PNG built in memory, so the vision probe needs no fixture file or network fetch.
export function solidPng([r, g, b], size = 64) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const strictTool = (name, description) => ({
  type: 'function', name, description, strict: true,
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
});
const valueSchema = { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false };
// Long enough (well over 1,024 tokens) to be eligible for automatic prompt caching.
const cachePrefix = Array.from({ length: 160 }, (_, index) =>
  `Reference note ${index + 1}: compatibility tests compare documented Responses API behavior across hosted models.`).join('\n');

const functionCalls = (response) => (response.output ?? []).filter((item) => item.type === 'function_call');
const textOf = (response) => response.output_text ?? '';

class ProbeOutcome extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
  }
}

export const foundryProbes = {
  async streaming(client, base) {
    const stream = await client.responses.create({ ...base, input: 'Reply with the single word compatibility.', stream: true });
    const types = new Set();
    let completed;
    for await (const event of stream) {
      types.add(event.type);
      if (event.type === 'response.completed') completed = event.response;
    }
    for (const type of ['response.created', 'response.output_text.delta', 'response.completed']) {
      assert.ok(types.has(type), `Stream did not emit ${type}`);
    }
    assert.ok(textOf(completed).trim() || completed.output?.length, 'Completed stream had no output');
  },
  async 'tool-call'(client, base) {
    const tool = strictTool('get_weather', 'Get the current weather for a city.');
    const response = await client.responses.create({
      ...base, input: 'What is the weather in Paris?', tools: [tool], tool_choice: { type: 'function', name: tool.name },
    });
    const [call] = functionCalls(response);
    assert.ok(call?.call_id && call.name === tool.name, 'Expected the forced function call');
    assert.equal(typeof JSON.parse(call.arguments).city, 'string', 'Function arguments did not match the strict schema');
  },
  async cache(client, base, model) {
    const body = {
      ...base, prompt_cache_key: `foundry-compat-${model.model}`,
      input: [{ role: 'user', content: `${cachePrefix}\n\nReply with the single word cached.` }],
    };
    let reported = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const cached = (await client.responses.create(body)).usage?.input_tokens_details?.cached_tokens;
      if (typeof cached === 'number') reported = true;
      if (attempt > 0 && cached > 0) return;
    }
    if (!reported) throw new ProbeOutcome('unknown', 'Usage never reported input_tokens_details.cached_tokens, so caching could not be observed.');
    throw new ProbeOutcome('gap', 'Repeated identical prompts reported 0 cached tokens.');
  },
  async 'parallel-tools'(client, base) {
    const response = await client.responses.create({
      ...base, parallel_tool_calls: true, tool_choice: 'required',
      tools: [strictTool('get_weather', 'Get the current weather for a city.'), strictTool('get_time', 'Get the local time for a city.')],
      input: 'In one turn, call get_weather for Paris and get_time for Tokyo. Call both tools now.',
    });
    const calls = functionCalls(response).map((call) => call.name);
    const names = new Set(calls);
    assert.ok(names.has('get_weather') && names.has('get_time'),
      `Returned ${calls.length} function call${calls.length === 1 ? '' : 's'}${calls.length ? ` (${calls.join(', ')})` : ''} instead of both get_weather and get_time`);
  },
  async vision(client, base) {
    const image = `data:image/png;base64,${solidPng([220, 20, 20]).toString('base64')}`;
    const response = await client.responses.create({ ...base, input: [{ role: 'user', content: [
      { type: 'input_text', text: 'What single color fills this image? Answer with one word.' },
      { type: 'input_image', image_url: image, detail: 'low' },
    ] }] });
    assert.match(textOf(response), /\bred\b/i, 'Did not identify the image color');
  },
  async 'strict-json'(client, base) {
    const response = await client.responses.create({
      ...base, input: 'Return a JSON object whose value is 7.',
      text: { format: { type: 'json_schema', name: 'compat_value', strict: true, schema: valueSchema } },
    });
    let parsed;
    try {
      parsed = JSON.parse(textOf(response));
    } catch {
      throw new ProbeOutcome('gap', 'Output was not valid JSON despite the strict json_schema format');
    }
    assert.deepEqual(parsed, { value: 7 }, 'JSON output did not match the strict schema answer {"value":7}');
  },
  async reasoning(client, base) {
    const response = await client.responses.create({
      ...base, reasoning: { effort: 'low', summary: 'auto' },
      input: 'A train leaves at 9:40 and arrives at 11:15. How many minutes is the trip? Reply with the number only.',
    });
    const tokens = response.usage?.output_tokens_details?.reasoning_tokens;
    const items = (response.output ?? []).some((item) => item.type === 'reasoning');
    assert.ok(tokens > 0 || items, 'No reasoning tokens or reasoning items were returned');
    assert.match(textOf(response), /\b95\b/, 'Reasoning answer was wrong');
  },
};

export function classifyProbeError(error, secrets = []) {
  const message = error?.error?.message ?? error?.message;
  // Probe-authored messages contain no service text, so they skip redaction and keep counts and tool names readable.
  const ownMessage = error instanceof ProbeOutcome || error?.name === 'AssertionError';
  const detail = ownMessage
    ? secrets.filter(Boolean).reduce((text, secret) => text.split(String(secret)).join('{redacted}'), String(message ?? ''))
    : sanitizeServiceMessage(message, secrets);
  const requestId = serviceRequestId(error);
  const evidence = { ...(detail ? { detail } : {}), ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}), ...(requestId ? { requestId } : {}) };
  if (error instanceof ProbeOutcome) return { status: error.status, ...evidence };
  const status = error?.status;
  const code = error?.error?.code ?? error?.code;
  if (status === 401 || status === 403) return { status: 'blocked', reason: 'access denied', ...evidence };
  if (status === 429) return { status: 'blocked', reason: 'rate limited or out of quota', ...evidence };
  if (code === 'DeploymentNotFound' || (status === 404 && /deployment/i.test(message ?? ''))) {
    return { status: 'blocked', reason: 'deployment not found', ...evidence };
  }
  // The service rejecting a documented request, or a wrong result, is a parity gap.
  if ([400, 404, 422].includes(status) || error?.name === 'AssertionError' || error instanceof SyntaxError) {
    return { status: 'gap', ...evidence };
  }
  return { status: 'unknown', reason: Number.isInteger(status) ? 'service error' : 'no service response', ...evidence };
}

export async function probeFoundryModel(client, model, { secrets = [], features = foundryFeatures, probes = foundryProbes } = {}) {
  const base = { model: model.deployment, store: false, max_output_tokens: 2048 };
  const cells = {};
  for (const { id } of features) {
    if (id === 'vision' && !model.vision) { cells[id] = { status: 'not-supported' }; continue; }
    if (id === 'reasoning' && !model.reasoning) { cells[id] = { status: 'not-applicable' }; continue; }
    try {
      await probes[id](client, base, model);
      cells[id] = { status: 'pass' };
    } catch (error) {
      cells[id] = classifyProbeError(error, [...secrets, model.deployment]);
    }
  }
  return { family: model.family, model: model.model, ...(model.reference ? { reference: true } : {}), ...(model.discovered ? { discovered: true } : {}), cells, fullParity: fullParity(cells) };
}

export function fullParity(cells) {
  const applicable = Object.values(cells).filter((cell) => !notApplicable.has(cell.status));
  return applicable.length > 0 && applicable.every((cell) => cell.status === 'pass');
}

// Compares each model with the previous report: fixed = gap/unknown/blocked -> pass; regressed = pass -> anything else.
export function compareWithPrevious(rows, previous) {
  const before = new Map((previous?.models ?? []).map((row) => [row.model, row]));
  return rows.map((row) => {
    const prior = before.get(row.model);
    if (!prior) return { ...row, since: { new: true, fixed: [], regressed: [] } };
    const fixed = [];
    const regressed = [];
    for (const [id, cell] of Object.entries(row.cells)) {
      const was = prior.cells?.[id]?.status;
      if (cell.status === 'pass' && was && was !== 'pass' && !notApplicable.has(was)) fixed.push(id);
      if (was === 'pass' && cell.status !== 'pass') regressed.push(id);
    }
    return { ...row, since: { new: false, fixed, regressed } };
  });
}

const cellText = {
  pass: '🟢', gap: '🟠', unknown: '?', blocked: 'blocked', 'not-supported': 'N/A', 'not-applicable': '–',
};
const escape = (text) => String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function sinceText(row) {
  if (row.since.new) return 'New';
  const parts = [];
  if (row.since.fixed.length) parts.push(`+${row.since.fixed.length}`);
  if (row.since.regressed.length) parts.push(`−${row.since.regressed.length}`);
  return parts.join(' ') || '0';
}

function sinceLabel(previous) {
  const date = previous?.generatedAt ? new Date(previous.generatedAt) : undefined;
  if (!date || Number.isNaN(date.getTime())) return 'Since last run';
  return `Since ${date.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

// Gaps are findings, not failures: the report is always written, and only setup errors throw.
// Without a deployments list (offline callers), the configured models are treated as the deployed set.
export async function runFoundryModels(config, { client, deployments, filter = '', previous, now = new Date(), sdkVersion, runId, concurrency = 4, probes } = {}) {
  const secrets = [config.apiKey, config.endpoint, new URL(config.endpoint).hostname].filter(Boolean);
  const { models: deployed, undeployed } = deployments ? mergeFoundryModels(config.models, deployments) : { models: config.models, undeployed: [] };
  const models = selectFoundryModels(deployed, filter);
  const skipped = deployed.filter((model) => !models.includes(model)).map((model) => model.model);
  const rows = await mapLimit(models, concurrency, (model) => probeFoundryModel(client, model, { secrets, probes }));
  const validPrevious = previous && Array.isArray(previous.models) ? previous : undefined;
  return {
    kind: 'foundry-models', generatedAt: now.toISOString(), sdkVersion, ...(runId ? { runId } : {}),
    features: foundryFeatures.map(({ id }) => id),
    ...(validPrevious ? { previous: { generatedAt: validPrevious.generatedAt, runId: validPrevious.runId } } : {}),
    // Every deployed model name, in display order, so the run form's checkboxes can be synced to the resource.
    ...(deployments ? { deployedModels: deployed.map((model) => model.model) } : {}),
    ...(undeployed.length ? { undeployed } : {}),
    ...(skipped.length ? { skipped } : {}),
    models: compareWithPrevious(rows, validPrevious),
  };
}

const shortfalls = new Set(['gap', 'unknown', 'blocked']);

function plainReason(cell) {
  // Assertion details can be multi-line diffs; only the first line is a readable sentence.
  const detail = (cell.detail ?? '').replace(/\s*\{value\}/g, '').split('\n')[0].match(/^.*?[.!?](?=\s|$)|^.*$/)[0].trim();
  const message = detail ? detail.replace(/[.!?]?$/, '.') : '';
  if (cell.httpStatus) return `HTTP ${cell.httpStatus}${cell.reason ? ` (${cell.reason})` : ''}: "${message || 'no message returned'}"`;
  return [cell.reason ? `${cell.reason[0].toUpperCase()}${cell.reason.slice(1)}.` : '', message].filter(Boolean).join(' ') || 'No detail returned.';
}

const joinNames = (names) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// One bullet per feature and reason, naming every model that fell short the same way.
function explainShortfalls(rows) {
  const groups = new Map();
  for (const { id, label } of foundryFeatures) {
    for (const row of rows) {
      const cell = row.cells[id];
      if (!shortfalls.has(cell.status)) continue;
      const intermittent = row.since.regressed.includes(id) ? ' It passed in the previous run, so this may be intermittent.' : '';
      const reason = `${plainReason(cell)}${intermittent}`;
      const key = `${id}\n${reason}`;
      if (!groups.has(key)) groups.set(key, { label, reason, models: [] });
      groups.get(key).models.push(row.model);
    }
  }
  return [...groups.values()].map(({ label, reason, models }) => `- **${label}** (${escape(joinNames(models))}): ${escape(reason)}`);
}

export function renderFoundrySummary(report) {
  const rows = report.models;
  const candidates = rows.filter((row) => !row.reference);
  const short = candidates.filter((row) => !row.fullParity).length;
  const since = sinceLabel(report.previous);
  const header = ['Provider', 'Model', ...foundryFeatures.map((feature) => feature.label), 'Full parity', since];
  const lines = [
    `## ${short} of ${candidates.length} Foundry models fall short of OpenAI parity`, '',
    `Responses API on \`/openai/v1\` with \`openai\` ${report.sdkVersion}. Each column is one live probe of documented OpenAI behavior.`, '',
    `| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`,
  ];
  let family;
  for (const row of rows) {
    const cells = foundryFeatures.map(({ id }) => {
      const cell = row.cells[id];
      if (row.since.fixed.includes(id)) return '🔵';
      if (row.since.regressed.includes(id)) return `🔴${cell.status === 'pass' ? '' : ` ${cellText[cell.status]}`}`.trim();
      return cellText[cell.status] ?? '?';
    });
    const provider = row.family === family ? '' : `**${escape(row.family)}**`;
    family = row.family;
    lines.push(`| ${[provider, `${escape(row.model)}${row.reference ? ' _(reference)_' : ''}`, ...cells,
      row.fullParity ? '✅ Yes' : '❌ No', sinceText(row)].join(' | ')} |`);
  }
  const fixedSince = since.replace(/^Since/, 'since');
  lines.push('', `🟢 Passes on Responses · 🔵 Fixed ${fixedSince} · 🟠 Gap · 🔴 Regressed ${fixedSince} · ` +
    '`?` Not observable · `N/A` Model has no image input · `–` Not a reasoning model · `blocked` Access, quota, or deployment error');
  const reasons = explainShortfalls(rows);
  if (reasons.length) lines.push('', '### Why models fall short', '', ...reasons);
  const discovered = rows.filter((row) => row.discovered).map((row) => `\`${escape(row.model)}\``);
  const notes = [
    discovered.length && `- **Newly deployed, not in the Foundry config:** ${joinNames(discovered)}. Provider is inferred from the name and every feature is probed; add a config entry to declare vision or reasoning as N/A.`,
    report.skipped?.length && `- **Not selected in the run form, not tested:** ${joinNames(report.skipped.map((name) => `\`${escape(name)}\``))}.`,
    report.undeployed?.length && `- **In the Foundry config but no longer deployed, not tested:** ${joinNames(report.undeployed.map((name) => `\`${escape(name)}\``))}.`,
  ].filter(Boolean);
  if (notes.length) lines.push('', '### Models found on the Foundry resource', '', ...notes);
  const findings = rows.flatMap((row) => foundryFeatures
    .filter(({ id }) => ['gap', 'unknown', 'blocked'].includes(row.cells[id].status))
    .map(({ id, label }) => {
      const cell = row.cells[id];
      const why = [cell.reason, cell.httpStatus ? `HTTP ${cell.httpStatus}` : '', cell.detail].filter(Boolean).join('; ');
      return `| ${escape(row.model)} | ${label} | ${cellText[cell.status]} | ${escape(why || 'No detail returned')} | ${cell.requestId ? `\`${cell.requestId}\`` : ''} |`;
    }));
  if (findings.length) {
    lines.push('', '<details><summary>Why each cell is not a pass</summary>', '',
      '| Model | Feature | Result | Evidence | Request ID |', '| --- | --- | --- | --- | --- |', ...findings, '', '</details>');
  }
  return `${lines.join('\n')}\n`;
}
