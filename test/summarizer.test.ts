import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  buildActivityPrompt,
  buildSystemPrompt,
  extractChatContent,
  normalizeSummaryPage,
  probeSummarizer,
  resolveStyleInstruction,
  summarizeActivity,
  SUMMARY_MAX_CHARS,
  SUMMARY_STYLE_PRESETS,
  type ActivityRecord,
} from '../src/summarizer/activity-summary.js';
import {
  chatCompletionsUrl,
  providerModels,
  readPiKey,
  resolveProviderEndpoint,
  resolveSummarizerCredentials,
} from '../src/summarizer/credentials.js';
import { maskSecret, scrubSecrets } from '../src/utils/secret-scrub.js';
import { attachActivityResult, parseSummarizerArg } from '../src/bridge/router.js';
import { captureRawPayload } from '../src/adapters/base.js';

// ─── /summarizer argument parsing ───────────────────────────

test('parseSummarizerArg accepts endpoint|model|key', () => {
  assert.deepEqual(parseSummarizerArg('https://host/v1|m-1|sk-abcdefghijklmnop'), {
    ok: true,
    endpoint: 'https://host/v1',
    provider: undefined,
    model: 'm-1',
    apiKey: 'sk-abcdefghijklmnop',
  });
});

test('parseSummarizerArg treats a bare name as a pi provider and leaves the key optional', () => {
  assert.deepEqual(parseSummarizerArg('opencode-go|deepseek-v4.1-flash'), {
    ok: true,
    endpoint: '',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    apiKey: undefined,
  });
});

test('parseSummarizerArg rejects incomplete arguments with the syntax', () => {
  const missing = parseSummarizerArg('https://host/v1');
  assert.equal(missing.ok, false);
  assert.match((missing as { error: string }).error, /endpoint>\|<model>/);

  const tooMany = parseSummarizerArg('a|b|c|d');
  assert.equal(tooMany.ok, false);

  const emptyModel = parseSummarizerArg('opencode-go|');
  assert.equal(emptyModel.ok, false);
});

// ─── credential resolution ──────────────────────────────────

function withPiDir(files: Record<string, unknown>): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pi-agent-'));
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify(value), 'utf-8');
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  return {
    dir,
    restore: () => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const PI_AUTH = { 'opencode-go': { type: 'api_key', key: 'oc_testkeyvalue123456' } };
const PI_STORE = {
  'opencode-go': {
    models: [
      { id: 'deepseek-v4.1-flash', api: 'openai-completions', baseUrl: 'https://opencode.ai/inference/go/v1' },
      { id: 'other-model', api: 'openai-completions', baseUrl: 'https://other.example/v1' },
    ],
  },
};

test('a provider-based config resolves its key and endpoint from the pi catalog', () => {
  const fixture = withPiDir({ 'auth.json': PI_AUTH, 'models-store.json': PI_STORE });
  try {
    assert.equal(readPiKey('opencode-go'), 'oc_testkeyvalue123456');
    assert.equal(resolveProviderEndpoint('opencode-go', 'deepseek-v4.1-flash'), 'https://opencode.ai/inference/go/v1');
    assert.deepEqual(providerModels('opencode-go'), ['deepseek-v4.1-flash', 'other-model']);

    const creds = resolveSummarizerCredentials({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
    assert.equal(creds?.apiKey, 'oc_testkeyvalue123456');
    assert.equal(creds?.endpoint, 'https://opencode.ai/inference/go/v1');
    assert.equal(creds?.source, 'opencode-go');
  } finally {
    fixture.restore();
  }
});

test('an inline config uses the stored endpoint and key without touching the pi catalog', () => {
  const creds = resolveSummarizerCredentials({
    endpoint: 'https://host/v1/',
    model: 'm-1',
    apiKey: 'sk-inlinekeyvalue123',
  });
  assert.deepEqual(creds, {
    endpoint: 'https://host/v1',
    model: 'm-1',
    apiKey: 'sk-inlinekeyvalue123',
    source: 'config',
  });
});

test('missing credentials resolve to null so callers keep the batched Activity path', () => {
  const fixture = withPiDir({ 'auth.json': {}, 'models-store.json': PI_STORE });
  try {
    assert.equal(resolveSummarizerCredentials(undefined), null);
    assert.equal(resolveSummarizerCredentials({ provider: 'opencode-go', model: 'x' }), null);
    assert.equal(resolveSummarizerCredentials({ endpoint: 'https://host/v1', model: '' }), null);
  } finally {
    fixture.restore();
  }
});

test('chatCompletionsUrl appends the path once', () => {
  assert.equal(chatCompletionsUrl('https://h/v1'), 'https://h/v1/chat/completions');
  assert.equal(chatCompletionsUrl('https://h/v1///'), 'https://h/v1/chat/completions');
  assert.equal(chatCompletionsUrl('https://h/v1/chat/completions'), 'https://h/v1/chat/completions');
});

// ─── prompt and page shaping ────────────────────────────────

const RECORDS: ActivityRecord[] = [
  { toolCallId: 'c1', toolName: 'read', use: '{"file_path":"a.ts"}', result: 'export const a = 1' },
  { toolCallId: 'c2', toolName: 'bash', use: 'npm test' },
];

test('buildActivityPrompt numbers the calls and includes the task for context', () => {
  const prompt = buildActivityPrompt(RECORDS, '修一下测试');
  assert.match(prompt, /任务：修一下测试/);
  assert.match(prompt, /1\. \[read\] \{"file_path":"a\.ts"\}/);
  assert.match(prompt, /结果: export const a = 1/);
  assert.match(prompt, /2\. \[bash\] npm test/);
});

test('buildActivityPrompt reports how many earlier calls were dropped', () => {
  const many: ActivityRecord[] = Array.from({ length: 90 }, (_, i) => ({ toolName: 'bash', use: `cmd-${i}` }));
  const prompt = buildActivityPrompt(many);
  assert.match(prompt, /更早的 10 次调用已省略/);
  assert.match(prompt, /11\. \[bash\] cmd-10/);
});

test('normalizeSummaryPage turns a stray list back into prose instead of dropping the page', () => {
  assert.equal(
    normalizeSummaryPage('```text\nActivity\n1. 读文件\n2. 跑测试\n小结：完成\n```'),
    '读文件。跑测试。小结：完成',
  );
  assert.equal(normalizeSummaryPage('- 改适配器\n- 跑测试'), '改适配器。跑测试');
  assert.equal(normalizeSummaryPage('## 活动\n**正文**一段'), '活动。正文一段');
});

test('normalizeSummaryPage keeps paragraphs and cuts on a sentence boundary', () => {
  assert.equal(
    normalizeSummaryPage('第一段说完。\n\n第二段说完。'),
    '第一段说完。\n\n第二段说完。',
  );

  const long = `${'这是一句话。'.repeat(400)}`;
  const capped = normalizeSummaryPage(long);
  assert.ok(capped.length <= SUMMARY_MAX_CHARS);
  assert.ok(capped.endsWith('。'));
});

test('normalizeSummaryPage caps the paragraph count', () => {
  const page = normalizeSummaryPage(['一。', '二。', '三。', '四。', '五。'].join('\n\n'));
  assert.equal(page.split('\n\n').length, 3);
});

test('style presets and free text resolve to the sentence that steers the model', () => {
  assert.equal(resolveStyleInstruction(undefined), SUMMARY_STYLE_PRESETS.plain);
  assert.equal(resolveStyleInstruction('terse'), SUMMARY_STYLE_PRESETS.terse);
  assert.equal(resolveStyleInstruction('简报'), '简报');
  assert.equal(resolveStyleInstruction('日志'), SUMMARY_STYLE_PRESETS.diary);
  assert.equal(resolveStyleInstruction('Terse'), SUMMARY_STYLE_PRESETS.terse);

  const free = '像给同事口头说明，不用形容词';
  assert.equal(resolveStyleInstruction(free), free);
  assert.match(buildSystemPrompt(free), new RegExp(free));
  assert.match(buildSystemPrompt('retro'), /复盘口吻/);
});

test('extractChatContent reads both string and typed-part payloads', () => {
  assert.equal(extractChatContent({ choices: [{ message: { content: 'hi' } }] }), 'hi');
  assert.equal(extractChatContent({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { text: 'b' }] } }] }), 'ab');
  assert.equal(extractChatContent({}), '');
  assert.equal(extractChatContent(null), '');
});

// ─── pairing results with calls ─────────────────────────────

test('attachActivityResult pairs by toolCallId when the SDK provides one', () => {
  const records: ActivityRecord[] = [
    { toolCallId: 'c1', toolName: 'read', use: 'a' },
    { toolCallId: 'c2', toolName: 'read', use: 'b' },
  ];
  attachActivityResult(records, { type: 'tool_result', content: '', toolCallId: 'c1', raw: 'first' });
  assert.deepEqual(records.map((r) => r.result), ['first', undefined]);
});

test('attachActivityResult falls back to the newest open call of the same tool', () => {
  const records: ActivityRecord[] = [
    { toolName: 'bash', use: 'a', result: 'done' },
    { toolName: 'read', use: 'b' },
    { toolName: 'bash', use: 'c' },
  ];
  attachActivityResult(records, { type: 'tool_result', content: '', toolName: 'bash', raw: 'second' });
  assert.deepEqual(records.map((r) => r.result), ['done', undefined, 'second']);
});

test('attachActivityResult ignores messages without a raw payload', () => {
  const records: ActivityRecord[] = [{ toolName: 'bash', use: 'a' }];
  attachActivityResult(records, { type: 'tool_result', content: '  ↳ Exit: 0', toolName: 'bash' });
  assert.equal(records[0].result, undefined);
});

// ─── secret handling ────────────────────────────────────────

test('scrubSecrets masks prefixed keys, bearer tokens and assigned values in free text', () => {
  assert.equal(scrubSecrets('key is sk-abcdefghijklmnopqrst'), 'key is sk-***');
  assert.equal(scrubSecrets('oc_abcdefghijklmnop1234'), 'oc_***');
  assert.equal(scrubSecrets('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer ***');
  assert.equal(scrubSecrets('api_key=abcdefghijklmnop'), 'api_key=***');
  assert.equal(scrubSecrets('普通的一句话，没有密钥'), '普通的一句话，没有密钥');
});

test('maskSecret shows a recognisable head and the length only', () => {
  assert.equal(maskSecret('oc_abcdefghijklmnop'), 'oc_a…len19');
  assert.equal(maskSecret(''), '未设置');
  assert.equal(maskSecret(undefined), '未设置');
  assert.equal(maskSecret('short'), '***');
});

test('captureRawPayload keeps the payload on one bounded line', () => {
  assert.equal(captureRawPayload({ command: 'echo   hi' }), '{"command":"echo hi"}');
  assert.equal(captureRawPayload('a\nb'), 'a b');
  assert.equal(captureRawPayload(undefined), '');
  assert.ok(captureRawPayload('x'.repeat(5_000)).length <= 1_203);
});

// ─── the HTTP call ──────────────────────────────────────────

test('summarizeActivity posts to chat/completions and returns the condensed page', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({
      choices: [{ message: { content: '1. 读文件\n2. 跑测试\n小结：全部通过' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const page = await summarizeActivity(RECORDS, {
      endpoint: 'https://opencode.ai/inference/go/v1',
      model: 'deepseek-v4.1-flash',
      apiKey: 'oc_secret',
      source: 'test',
    }, '跑测试');

    assert.equal(page, '读文件。跑测试。小结：全部通过');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://opencode.ai/inference/go/v1/chat/completions');
    const headers = requests[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer oc_secret');
    assert.equal(headers['x-opencode-client'], 'wcli');
    assert.ok(headers['x-opencode-session'], 'opencode requires a session id to route');
    const body = JSON.parse(String(requests[0].init.body));
    assert.equal(body.model, 'deepseek-v4.1-flash');
    assert.equal(body.stream, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('summarizeActivity returns null on an HTTP error so the caller can fall back', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"error":"quota"}', { status: 429 })) as typeof fetch;
  try {
    const page = await summarizeActivity(RECORDS, {
      endpoint: 'https://host/v1',
      model: 'm',
      apiKey: 'k',
      source: 'test',
    });
    assert.equal(page, null);
  } finally {
    globalThis.fetch = original;
  }
});

test('summarizeActivity returns null when the model answers with nothing usable', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 })) as typeof fetch;
  try {
    assert.equal(await summarizeActivity(RECORDS, {
      endpoint: 'https://host/v1',
      model: 'm',
      apiKey: 'k',
      source: 'test',
    }), null);
  } finally {
    globalThis.fetch = original;
  }
});

test('summarizeActivity makes no request when there is nothing to summarize', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as typeof fetch;
  try {
    assert.equal(await summarizeActivity([], { endpoint: 'https://host/v1', model: 'm', apiKey: 'k', source: 't' }), null);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('probeSummarizer reports the failure reason instead of throwing', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"error":"bad key sk-abcdefghijklmnop"}', { status: 401 })) as typeof fetch;
  try {
    const result = await probeSummarizer({ endpoint: 'https://host/v1', model: 'm', apiKey: 'k', source: 't' });
    assert.equal(result.ok, false);
    assert.match(result.detail, /HTTP 401/);
    assert.doesNotMatch(result.detail, /sk-abcdefghijklmnop/);
  } finally {
    globalThis.fetch = original;
  }
});

test('the built-in default provider applies when no credentials are configured', () => {
  const fixture = withPiDir({ 'auth.json': PI_AUTH, 'models-store.json': PI_STORE });
  try {
    const creds = resolveSummarizerCredentials(undefined);
    assert.equal(creds?.apiKey, 'oc_testkeyvalue123456');
    assert.equal(creds?.model, 'deepseek-v4.1-flash');
    assert.equal(creds?.endpoint, 'https://opencode.ai/inference/go/v1');
    assert.match(creds?.source ?? '', /默认/);

    // A style-only config must not lose the default credentials.
    const styled = resolveSummarizerCredentials({ style: 'retro' });
    assert.equal(styled?.apiKey, 'oc_testkeyvalue123456');
  } finally {
    fixture.restore();
  }
});

test('the off switch wins over a resolvable default', () => {
  const fixture = withPiDir({ 'auth.json': PI_AUTH, 'models-store.json': PI_STORE });
  try {
    assert.equal(resolveSummarizerCredentials({ enabled: false }), null);
    assert.equal(resolveSummarizerCredentials({ enabled: false, style: 'retro' }), null);
  } finally {
    fixture.restore();
  }
});
