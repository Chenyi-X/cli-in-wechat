import { randomUUID } from 'node:crypto';
import { fetchWithRetry } from '../utils/http.js';
import { log } from '../utils/logger.js';
import { scrubSecrets } from '../utils/secret-scrub.js';
import { chatCompletionsUrl, type SummarizerCredentials } from './credentials.js';

/** One tool call as captured at the adapter's emit site (already truncated). */
export interface ActivityRecord {
  toolCallId?: string;
  toolName?: string;
  use: string;
  result?: string;
}

/** Hard budget for one summarizer call. Past this the caller falls back to the
 *  existing Activity batching; a slow summary must never hold the reply hostage. */
export const SUMMARY_TIMEOUT_MS = 60_000;
export const PROBE_TIMEOUT_MS = 15_000;
/** Output page budget, matching one WeChat activity page. */
export const SUMMARY_MAX_CHARS = 1400;
const MAX_RECORDS_IN_PROMPT = 80;
const MAX_PROMPT_BYTES = 32_768;

/** Writing styles for the activity page. A preset name maps to one sentence that is
 *  appended to the system prompt; anything unrecognised is treated as free text, so a
 *  user can write their own instruction without a code change. */
export const SUMMARY_STYLE_PRESETS: Record<string, string> = {
  plain: '平实地按时间顺序叙述做了什么，只写动作和结果，不加评价。',
  terse: '用短句写，一句一件事，不写铺垫和过渡，能省的字都省。',
  retro: '用复盘口吻，说清每一步为什么这么做，以及哪里返工了、为什么。',
  report: '先说结论，再补依据；读者只需知道结果和它靠什么得到。',
  diary: '像值班日志，按事件与处置写，出问题的步骤点明现象和处理方式。',
  story: '当成一个小故事讲，可以有卡住、绕路、找到办法的顺序感，不编造细节。',
};

/** Chinese aliases; they only need to point at a preset above. */
const STYLE_ALIASES: Record<string, string> = {
  '平实': 'plain',
  '简洁': 'terse',
  '复盘': 'retro',
  '汇报': 'report',
  '日志': 'diary',
  '故事': 'story',
};

/** The style names offered to the user. */
export const SUMMARY_STYLE_NAMES = Object.keys(SUMMARY_STYLE_PRESETS);

/** Resolve a configured style into the sentence that actually steers the model.
 *  Unrecognised input is free text and passes through unchanged. */
export function resolveStyleInstruction(style?: string): string {
  const trimmed = (style || '').trim();
  if (!trimmed) return SUMMARY_STYLE_PRESETS.plain;
  const key = STYLE_ALIASES[trimmed] || trimmed.toLowerCase();
  return SUMMARY_STYLE_PRESETS[key] || trimmed;
}

const SYSTEM_PROMPT_HEAD = [
  '你是活动日志作者。输入是一段 Agent 执行日志（按时间排列的工具调用）。',
  '用中文自然段写这段执行，规则：',
  '- 一到两段散文，不要编号、列表符、标题、粗体、代码块。',
  '- 整段不超过 400 字，超了就合并步骤，不要靠删结果来压长度。',
  '- 按时间讲清做了什么，同类操作合并说，文件名、命令、工具名照抄原文不意译。',
  '- 有报错或重试的步骤要点明，不要写成一路顺风。',
  '- 末尾交代结果状态：完成、未完成，或卡在哪里。',
  '- 不写问候语，不解释你自己的写法。',
].join('\n');

/** Full system prompt for one style. */
export function buildSystemPrompt(style?: string): string {
  return `${SYSTEM_PROMPT_HEAD}\n写作风格：${resolveStyleInstruction(style)}`;
}

/** Build the user turn: the task (for context) plus the numbered tool records. */
export function buildActivityPrompt(records: ActivityRecord[], taskPrompt = ''): string {
  const shown = records.slice(-MAX_RECORDS_IN_PROMPT);
  const omitted = records.length - shown.length;
  const lines: string[] = [];

  const task = taskPrompt.replace(/\s+/g, ' ').trim();
  if (task) lines.push(`任务：${task.length > 300 ? `${task.slice(0, 300)}…` : task}`, '');

  if (omitted > 0) lines.push(`（更早的 ${omitted} 次调用已省略）`);
  lines.push(`工具调用共 ${records.length} 次：`);

  shown.forEach((record, index) => {
    const seq = omitted + index + 1;
    const name = record.toolName || 'Tool';
    lines.push(`${seq}. [${name}] ${record.use || '(无参数)'}`);
    if (record.result) lines.push(`   结果: ${record.result}`);
  });

  const text = lines.join('\n');
  return text.length > MAX_PROMPT_BYTES ? `${text.slice(0, MAX_PROMPT_BYTES)}\n…(已截断)` : text;
}

interface ChatChoiceMessage {
  content?: unknown;
}

/** OpenAI-compatible payloads put the text in `content`, which may be a string or an
 *  array of typed parts (some gateways return the latter for chat completions). */
export function extractChatContent(payload: unknown): string {
  const choices = (payload as { choices?: unknown })?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const message = (choices[0] as { message?: ChatChoiceMessage })?.message;
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const text = (part as { text?: unknown })?.text;
        return typeof text === 'string' ? text : '';
      })
      .join('');
  }
  return '';
}

/** Trim model output to one page of prose. A model that slips back into list form still
 *  produces readable text: markers are dropped and consecutive lines are joined into
 *  sentences, rather than the page being thrown away. */
export function normalizeSummaryPage(raw: string): string {
  const withoutFences = raw
    .replace(/\r/g, '')
    .replace(/^\s*```[a-zA-Z]*\s*$/gm, '')
    .replace(/```/g, '');

  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    paragraphs.push(current.join(''));
    current = [];
  };

  for (const rawLine of withoutFences.split('\n')) {
    const line = rawLine
      .replace(/^\s*#{1,6}\s*/, '')
      .replace(/^\s*(?:[-*•]|•)\s+/, '')
      .replace(/^\s*\d+[.、)]\s*/, '')
      .replace(/\*\*/g, '')
      .replace(/^activity\s*[:：]?$/i, '')
      .trim();
    if (!line) { flush(); continue; }
    const previous = current[current.length - 1];
    if (previous && !/[。！？；：…）」』]$/.test(previous)) current.push('。');
    current.push(line);
  }
  flush();

  const joined = paragraphs.slice(0, 3).join('\n\n');
  return truncateAtSentence(joined, SUMMARY_MAX_CHARS);
}

/** Cut on a sentence boundary when one is available inside the budget. */
function truncateAtSentence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const boundary = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'));
  return boundary > maxChars * 0.5 ? slice.slice(0, boundary + 1) : `${slice.slice(0, maxChars - 1)}…`;
}

/** opencode's gateway refuses to route a request without a session id, so one id is
 *  kept for the life of the process and reused by every call. */
const SUMMARY_SESSION_ID = randomUUID();

function requestHeaders(creds: SummarizerCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${creds.apiKey}`,
  };
  // opencode's gateway attributes traffic by client and requires a session id to route.
  // Both stay scoped to their host: other OpenAI-compatible endpoints ignore them.
  if (/opencode\.ai/i.test(creds.endpoint)) {
    headers['x-opencode-client'] = 'wcli';
    headers['x-opencode-session'] = SUMMARY_SESSION_ID;
  }
  return headers;
}

/** Redacted one-line reason for logs and user-facing fallbacks. */
function describeFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return scrubSecrets(message).slice(0, 160);
}

interface ChatOptions {
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
  label: string;
  /** Probe calls only care about auth and routing, so an empty body is still a pass. */
  requireContent?: boolean;
}

async function postChat(
  creds: SummarizerCredentials,
  messages: Array<{ role: string; content: string }>,
  options: ChatOptions,
): Promise<string> {
  const res = await fetchWithRetry(chatCompletionsUrl(creds.endpoint), {
    method: 'POST',
    headers: requestHeaders(creds),
    body: JSON.stringify({
      model: creds.model,
      messages,
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: false,
    }),
    timeoutMs: options.timeoutMs,
    retries: 0,
    label: options.label,
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${detail ? `: ${scrubSecrets(detail).slice(0, 120)}` : ''}`);
  }

  const payload = await res.json().catch(() => null);
  const content = extractChatContent(payload);
  if (!content.trim() && options.requireContent !== false) throw new Error('响应为空');
  return content;
}

/** One summarizer call. Returns the page body, or null when the call failed — the
 *  caller then keeps the existing batched Activity behaviour. */
export async function summarizeActivity(
  records: ActivityRecord[],
  creds: SummarizerCredentials,
  taskPrompt = '',
  style?: string,
): Promise<string | null> {
  if (records.length === 0) return null;
  try {
    const content = await postChat(
      creds,
      [
        { role: 'system', content: buildSystemPrompt(style) },
        { role: 'user', content: buildActivityPrompt(records, taskPrompt) },
      ],
      { timeoutMs: SUMMARY_TIMEOUT_MS, maxTokens: 2_000, temperature: 0.2, label: 'activity-summary' },
    );
    const page = normalizeSummaryPage(content);
    if (!page) throw new Error('摘要为空');
    return page;
  } catch (err) {
    log.warn(`[summarizer] 生成活动摘要失败 (${creds.model}): ${describeFailure(err)}`);
    return null;
  }
}

export interface ProbeResult {
  ok: boolean;
  detail: string;
}

/** One-token round trip used by `/summarizer` to prove the pasted credentials work.
 *  Success means the endpoint answered 2xx — a reasoning model can spend its whole
 *  budget on reasoning and return no text, which still proves key and routing. */
export async function probeSummarizer(creds: SummarizerCredentials): Promise<ProbeResult> {
  try {
    const content = await postChat(
      creds,
      [{ role: 'user', content: 'ping' }],
      { timeoutMs: PROBE_TIMEOUT_MS, maxTokens: 8, temperature: 0, label: 'summarizer-probe', requireContent: false },
    );
    return { ok: true, detail: content.trim() ? `回复 ${content.trim().slice(0, 20)}` : '连接正常（无正文返回）' };
  } catch (err) {
    return { ok: false, detail: describeFailure(err) };
  }
}
