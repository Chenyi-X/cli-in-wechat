import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';
import { log } from '../utils/logger.js';
import { ILinkClient, isDeliveryFinalizationError } from '../ilink/client.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { SessionManager } from './session.js';
import { formatResponse, formatTokens } from './formatter.js';
import type { WeixinMessage } from '../ilink/types.js';
import type { BridgeConfig, SummarizerConfig } from '../config.js';
import {
  DEFAULT_SUMMARIZER_MODEL,
  DEFAULT_SUMMARIZER_PROVIDER,
  loadConfig,
  saveConfig,
} from '../config.js';
import { DEFAULT_SETTINGS, type AskUserRequest, type MsgMode, type IntermediateMessage } from '../adapters/base.js';
import type { DownloadedMedia } from '../utils/media.js';
import { maskSecret } from '../utils/secret-scrub.js';
import {
  probeSummarizer,
  resolveStyleInstruction,
  summarizeActivity,
  SUMMARY_STYLE_NAMES,
  type ActivityRecord,
} from '../summarizer/activity-summary.js';
import {
  providerModels,
  readPiKey,
  resolveProviderEndpoint,
  resolveSummarizerCredentials,
} from '../summarizer/credentials.js';

interface ActiveTask { abort: AbortController; tool: string }
interface PendingQuestion { resolve: (answer: string) => void; timeout: ReturnType<typeof setTimeout>; toolName: string }

/** Built fresh per call: a shared /g regex carries lastIndex state across calls. */
const sendFileMarkerRegex = (): RegExp => /\[SEND_FILE:\s*([^\]]+)\]/g;

/** Longest partial `[SEND_FILE: …` head we will hold back waiting for its closing `]`.
 *  Bounded so a marker that never terminates cannot buffer a whole response. */
const MAX_MARKER_CARRY = 256;

/**
 * Build a stripper for `[SEND_FILE: …]` markers in text about to be streamed to WeChat.
 *
 * parseAndSendFiles() removes these markers, but only from the FINAL consolidated
 * response. In normal/verbose msgMode the text is also pushed to WeChat as it streams,
 * which bypasses that strip entirely — so the raw marker leaked into the chat. Since the
 * marker is almost always the last thing in a response, nothing arrives to interrupt the
 * 2.5s flush debounce, making the leak reliably reproducible rather than a rare race.
 *
 * Stateful because a marker can straddle two streamed blocks: an unterminated head is
 * held back and rejoined with the next block, so neither half reaches the chat. If the
 * closing `]` never arrives the head is dropped rather than emitted — the marker is a
 * token we inject ourselves, so a run-on `[SEND_FILE:` is a broken marker, not prose.
 *
 * One stripper per request; do not share across users.
 */
export function createSendFileMarkerStripper(): (text: string) => string {
  let carry = '';
  return (text: string): string => {
    const combined = carry + text;
    carry = '';
    let out = combined.replace(sendFileMarkerRegex(), '');
    const head = /\[SEND_FILE:[^\]]*$/.exec(out);
    if (head) {
      out = out.slice(0, head.index);
      if (head[0].length <= MAX_MARKER_CARRY) carry = head[0];
    }
    return out.trim();
  };
}

const TOOL_ALIASES: Record<string, string> = {
  claude: 'claude', cc: 'claude',
  codex: 'codex', cx: 'codex',
  gemini: 'gemini', gm: 'gemini',
  kimi: 'kimi', km: 'kimi',
  opencode: 'opencode', oc: 'opencode',
  pi: 'pi',
};

const NORMAL_ACTIVITY_MAX_LINES_PER_MESSAGE = 12;
const NORMAL_ACTIVITY_MAX_CHARS_PER_MESSAGE = 1400;
const NORMAL_ACTIVITY_SPLIT_DELAY_MS = 5000;
/** Shown while the summarizer is working, and repeated only when the same session
 *  hits the fallback again after a reset. */
const ACTIVITY_SUMMARY_PENDING_NOTICE = '正在整理活动…';
const ACTIVITY_SUMMARY_DEGRADED_NOTICE = '[摘要服务不可用，已改分块]';

/** Pair a tool result with the call it belongs to. The SDK id is authoritative when
 *  present; otherwise the most recent call of the same tool that has no result yet is
 *  the honest guess, which matches how these adapters emit (call → result, in order). */
export function attachActivityResult(records: ActivityRecord[], msg: IntermediateMessage): void {
  const raw = msg.raw;
  if (!raw || records.length === 0) return;

  if (msg.toolCallId) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].toolCallId === msg.toolCallId) {
        if (!records[i].result) records[i].result = raw;
        return;
      }
    }
  }

  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.result) continue;
    if (!msg.toolName || !record.toolName || record.toolName === msg.toolName) {
      record.result = raw;
      return;
    }
    break;
  }

  const last = records[records.length - 1];
  if (last && !last.result) last.result = raw;
}

/** Parse `/summarizer` arguments: `<endpoint-or-provider>|<model>[|<key>]`.
 *  Returns a user-facing error string instead of throwing — this runs inside the
 *  command switch, where a throw would swallow the reply. */
export type SummarizerParseResult =
  | { ok: true; endpoint: string; model: string; apiKey?: string; provider?: string }
  | { ok: false; error: string };

export function parseSummarizerArg(arg: string): SummarizerParseResult {
  const trimmed = arg.trim();
  const parts = trimmed.split('|').map((part) => part.trim());
  if (parts.length < 2) {
    return {
      ok: false,
      error: [
        '格式: /summarizer <endpoint>|<model>|<key>',
        '或复用 pi provider: /summarizer <provider>|<model>',
        '查看: /summarizer   关闭: /summarizer off',
      ].join('\n'),
    };
  }

  if (parts.length > 3) {
    return { ok: false, error: '字段过多，用 | 分隔 endpoint、model、key 三段。' };
  }

  const [target, model, key] = parts;
  if (!target) return { ok: false, error: '端点为空。' };
  if (!model) return { ok: false, error: '模型名为空。' };

  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(target);
  return {
    ok: true,
    endpoint: isUrl ? target : '',
    provider: isUrl ? undefined : target,
    model,
    apiKey: key || undefined,
  };
}

/** Replies per /history page (fixed: /history has no count argument). */
const HISTORY_PAGE_SIZE = 5;

/** HH:MM for today, M-D HH:MM otherwise; the /history header only needs a glance value. */
function formatHistoryStamp(time: number): string {
  const d = new Date(time);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  return sameDay ? clock : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

export class Router {
  private ilink: ILinkClient;
  private registry: AdapterRegistry;
  private sessions: SessionManager;
  private config: BridgeConfig;
  private active = new Map<string, ActiveTask>();
  private lastResponse = new Map<string, { tool: string; text: string }>();
  private pendingQuestions = new Map<string, PendingQuestion>();
  /** /history paging cursor per user: the oldest entry id of the last shown page. */
  private historyCursor = new Map<string, string>();
  /** Users already told that the summarizer fell back, so a long run does not repeat
   *  the same notice for every overflow. Cleared by /new, /clear and /reset. */
  private summarizerNoticeSent = new Set<string>();
  private _lastSessionList: Array<{ id: string; date: string; summary: string }> | null = null;

  constructor(ilink: ILinkClient, registry: AdapterRegistry, sessions: SessionManager, config: BridgeConfig) {
    this.ilink = ilink;
    this.registry = registry;
    this.sessions = sessions;
    this.config = config;
  }

  start(): void {
    this.ilink.onMessage((msg, text, refText, media) => {
      this.handle(msg, text, refText, media).catch((e) => log.error('路由异常:', e));
    });
  }

  /** Abort every in-flight CLI task and cancel pending questions — called on shutdown so
   *  spawned children get a SIGTERM/taskkill instead of being orphaned. */
  stop(): void {
    const seen = new Set<AbortController>();
    for (const task of this.active.values()) {
      if (!seen.has(task.abort)) { seen.add(task.abort); task.abort.abort(); }
    }
    this.active.clear();
    for (const pending of this.pendingQuestions.values()) {
      clearTimeout(pending.timeout);
    }
    this.pendingQuestions.clear();
  }

  private resolveToolFromRefText(refText: string): string | undefined {
    // Parse tool from footer: "— DisplayName | ..."
    const footerMatch = refText.match(/— ([^\|\n]+?)(?:\s*\||\s*$)/m);
    if (footerMatch) return this.registry.getNameByDisplayName(footerMatch[1].trim());
    return undefined;
  }

  // ── getCli: determine terminal from @mention → ref footer → current session ──
  private getCli(uid: string, text: string, refText?: string): string {
    const atMatch = text.match(/^@(\w+)/);
    if (atMatch) {
      const resolved = TOOL_ALIASES[atMatch[1].toLowerCase()];
      if (resolved && this.registry.isAvailable(resolved)) return resolved;
    }
    if (refText) {
      const resolved = this.resolveToolFromRefText(refText);
      if (resolved && this.registry.isAvailable(resolved)) return resolved;
    }
    return this.sessions.get(uid).defaultTool || this.config.defaultTool;
  }

  private getDefaultMsgMode(): MsgMode {
    return this.normalizeMsgMode(DEFAULT_SETTINGS.msgMode);
  }

  private normalizeMsgMode(mode?: string): MsgMode {
    const v = (mode || '').toLowerCase();
    if (v === 'verbose' || v === 'normal' || v === 'compact') return v;
    return DEFAULT_SETTINGS.msgMode;
  }

  private normalizeModelArg(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';

    const unquoted = trimmed.replace(/^["'“”]+|["'“”]+$/g, '');
    const lower = unquoted.toLowerCase();
    if (lower === 'default' || lower === 'reset' || unquoted === '默认' || unquoted === '默认模型') {
      return '';
    }

const noTrailingSlash = unquoted.replace(/\/+$/, '');
    const noSlashDotTail = noTrailingSlash.replace(/(?:\/[.。．])+$/u, '');
    const normalized = noSlashDotTail.replace(/[。．.!！?？,，;；、]+$/u, '').trim();
    const finalModel = normalized || noSlashDotTail;
    const finalLower = finalModel.toLowerCase();

    if (!finalModel || finalLower === 'default' || finalLower === 'reset' || finalModel === '默认' || finalModel === '默认模型') {
      return '';
    }

    return finalModel;
  }

  private async handleSummarizerCommand(uid: string, arg: string): Promise<void> {
    const reply = (msg: string) => this.ilink.sendText(uid, msg);
    const normalized = arg.trim();

    if (/^style(\s|$)/i.test(normalized)) {
      await this.handleSummarizerStyle(uid, normalized.replace(/^style\s*/i, '').trim());
      return;
    }

    if (!normalized || normalized === 'show' || normalized === 'status') {
      await reply(this.describeSummarizerStatus());
      return;
    }

    if (normalized === 'off' || normalized === 'clear') {
      // Written as a flag, not a deletion: with a built-in default provider, an empty
      // config would mean "on" again.
      const latest = loadConfig();
      latest.summarizer = { ...(latest.summarizer || {}), enabled: false };
      saveConfig(latest);
      this.config.summarizer = latest.summarizer;
      await reply('摘要服务已关闭，Activity 超页时恢复分块发送。\n重新开启: /summarizer on');
      return;
    }

    if (normalized === 'on' || normalized === 'enable') {
      const latest = loadConfig();
      const next = { ...(latest.summarizer || {}) };
      delete next.enabled;
      latest.summarizer = next;
      saveConfig(latest);
      this.config.summarizer = next;
      await reply(this.describeSummarizerStatus());
      return;
    }

    const parsed = parseSummarizerArg(normalized);
    if (!parsed.ok) {
      await reply(parsed.error);
      return;
    }

    // A provider name resolves through the local pi catalog, so the endpoint stays in
    // sync with pi's own model list instead of being frozen into the bridge config.
    const endpoint = parsed.endpoint
      || (parsed.provider ? resolveProviderEndpoint(parsed.provider, parsed.model) : undefined)
      || '';
    if (!endpoint) {
      const known = parsed.provider ? providerModels(parsed.provider) : [];
      await reply(known.length > 0
        ? `未能解析 ${parsed.provider} 的端点。它的模型: ${known.slice(0, 12).join(', ')}`
        : `未能解析 ${parsed.provider || '端点'}。也可以直接给完整 URL：/summarizer https://host/v1|<model>|<key>`);
      return;
    }

    const apiKey = parsed.apiKey || (parsed.provider ? readPiKey(parsed.provider) : undefined);
    if (!apiKey) {
      await reply(`未找到 ${parsed.provider || '端点'} 的密钥。
格式: /summarizer <endpoint>|<model>|<key>`);
      return;
    }

    const next: SummarizerConfig = parsed.provider
      ? { provider: parsed.provider, model: parsed.model, ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}) }
      : { endpoint, model: parsed.model, apiKey: parsed.apiKey };
    // Style and the off switch are separate preferences; re-writing credentials keeps
    // the style but turns the service back on.
    const existingStyle = this.config.summarizer?.style;
    if (existingStyle) next.style = existingStyle;

    // Persist before probing: a failed probe is often transient (quota, network) and
    // asking the user to paste the key again is exactly what this command exists to
    // avoid.
    const latest = loadConfig();
    latest.summarizer = next;
    saveConfig(latest);
    this.config.summarizer = next;

    const creds = resolveSummarizerCredentials(next);
    const probe = creds ? await probeSummarizer(creds) : { ok: false, detail: '配置不完整' };

    await reply([
      '摘要服务已写入 config.json',
      `端点: ${endpoint}`,
      `模型: ${next.model}`,
      `密钥: ${maskSecret(apiKey)}`,
      `探活: ${probe.ok ? probe.detail : `失败：${probe.detail}`}`,
      probe.ok ? '' : '凭据已保存；任务结束时如仍不可用会自动回退到分块。',
      '建议 2 分钟内撤回上面那条含密钥的消息。',
    ].filter(Boolean).join('\n'));
  }

  private async handleSummarizerStyle(uid: string, arg: string): Promise<void> {
    const reply = (msg: string) => this.ilink.sendText(uid, msg);
    const current = this.config.summarizer;

    if (!arg) {
      await reply([
        `当前风格: ${current?.style || 'plain（默认）'}`,
        `可选: ${SUMMARY_STYLE_NAMES.join(' / ')}`,
        '也可直接写一句要求，例如：/summarizer style 像给同事口头说明，不用形容词',
        '复位: /summarizer style default',
      ].join('\n'));
      return;
    }

    const isDefault = ['default', 'reset', 'plain', '默认'].includes(arg.toLowerCase());
    const next: SummarizerConfig = { ...(current || {}) };
    if (isDefault) delete next.style;
    else next.style = arg;

    const latest = loadConfig();
    latest.summarizer = next;
    saveConfig(latest);
    this.config.summarizer = next;

    await reply(isDefault
      ? '风格已复位为 plain'
      : `风格 → ${arg}\n生效于：${resolveStyleInstruction(arg)}`);
  }

  private describeSummarizerStatus(): string {
    const cfg = this.config.summarizer;
    const creds = resolveSummarizerCredentials(cfg);

    if (cfg?.enabled === false) {
      return [
        '摘要服务: 已关闭',
        'Activity 超过一页时按 (i/n) 分块发送。',
        '开启: /summarizer on',
      ].join('\n');
    }

    if (!creds) {
      return [
        '摘要服务: 不可用',
        `默认配置 ${DEFAULT_SUMMARIZER_PROVIDER}|${DEFAULT_SUMMARIZER_MODEL} 在本地 pi 目录里找不到密钥或端点。`,
        'Activity 超过一页时按 (i/n) 分块发送。',
        '',
        '直接给凭据: /summarizer <endpoint>|<model>|<key>',
        '或复用 pi provider: /summarizer <provider>|<model>',
        '关闭: /summarizer off',
      ].join('\n');
    }

    return [
      '摘要服务: 已配置',
      `端点: ${creds.endpoint}`,
      `模型: ${creds.model}`,
      `来源: ${creds.source}`,
      `密钥: ${maskSecret(creds.apiKey)}`,
      `风格: ${cfg?.style || 'plain（默认）'}`,
      '超时 60 秒；失败时 Activity 回退到分块。',
      '',
      `换文风: /summarizer style <${SUMMARY_STYLE_NAMES.join('|')}>`,
      '换凭据: /summarizer <provider>|<model>   关闭: /summarizer off',
    ].join('\n');
  }

  /** Mirrors the splitter's single-message test, so "does it fit one page" is decided
   *  in exactly one place worth trusting: the same limits the splitter enforces. */
  private fitsOneActivityPage(lines: string[]): boolean {
    if (lines.length > NORMAL_ACTIVITY_MAX_LINES_PER_MESSAGE) return false;
    return ['Activity', ...lines].join('\n').length <= NORMAL_ACTIVITY_MAX_CHARS_PER_MESSAGE;
  }

  private splitNormalActivityLines(lines: string[]): string[][] {
    if (lines.length === 0) return [];

    const singlePayloadLength = ['Activity', ...lines].join('\n').length;
    if (lines.length <= NORMAL_ACTIVITY_MAX_LINES_PER_MESSAGE && singlePayloadLength <= NORMAL_ACTIVITY_MAX_CHARS_PER_MESSAGE) {
      return [lines.slice()];
    }

    const batches: string[][] = [];
    let current: string[] = [];
    let currentLen = 'Activity'.length;

    const flushCurrent = () => {
      if (current.length === 0) return;
      batches.push(current);
      current = [];
      currentLen = 'Activity'.length;
    };

    for (const line of lines) {
      const nextLen = currentLen + 1 + line.length;
      const exceedLineLimit = current.length >= NORMAL_ACTIVITY_MAX_LINES_PER_MESSAGE;
      const exceedCharLimit = nextLen > NORMAL_ACTIVITY_MAX_CHARS_PER_MESSAGE;
      if (current.length > 0 && (exceedLineLimit || exceedCharLimit)) flushCurrent();

      current.push(line);
      currentLen += 1 + line.length;
    }

    flushCurrent();
    return batches;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async sendTextAfterConfirmation(
    uid: string,
    text: string,
    options: Parameters<ILinkClient['sendText']>[2],
    context: string,
  ): Promise<void> {
    try {
      await this.ilink.sendText(uid, text, options);
    } catch (err) {
      if (!isDeliveryFinalizationError(err)) throw err;
      log.error(`[${context}] 消息已确认，等待本地交付状态恢复:`, err);
    }
  }

  private async sendNormalActivityBatches(uid: string, lines: string[], generation?: number): Promise<boolean> {
    const batches = this.splitNormalActivityLines(lines);
    if (batches.length <= 1) return false;

    for (let i = 0; i < batches.length; i++) {
      const title = `Activity (${i + 1}/${batches.length})`;
      await this.sendTextAfterConfirmation(
        uid,
        [title, ...batches[i]].join('\n'),
        { priority: 'activity', generation },
        'activity',
      );
      if (i < batches.length - 1) await this.sleep(NORMAL_ACTIVITY_SPLIT_DELAY_MS);
    }
    return true;
  }


  private async handle(msg: WeixinMessage, text: string, refText: string, media?: DownloadedMedia[]): Promise<void> {
    const uid = msg.from_user_id;
    if (!this.config.allowAllUsers && !this.config.allowedUsers.includes(uid)) return;
    const deliveryClient = this.ilink as ILinkClient & {
      getDeliveryStatus?: (userId: string) => { quota: { generation: number }; pending: unknown[] };
      recoverPending?: (userId: string) => Promise<unknown>;
    };
    const deliveryStatus = deliveryClient.getDeliveryStatus?.call(this.ilink, uid);
    const taskGeneration = deliveryStatus?.quota.generation;

    const trimmed = text.trim();

    // Any fresh inbound may be the user's request to resume durable output.
    // The exact bare command is consumed; all other text continues normally.
    const recoverPending = deliveryClient.recoverPending;
    if (trimmed === '继续' && recoverPending && deliveryStatus?.pending.length) {
      const stopTyping = await this.ilink.startTyping(uid);
      try {
        await recoverPending.call(this.ilink, uid);
      } catch (err) {
        log.error(`[delivery] 恢复 ${uid} 的排队消息失败:`, err);
      } finally {
        stopTyping();
      }
      return;
    }
    if (recoverPending) {
      try {
        await recoverPending.call(this.ilink, uid);
      } catch (err) {
        log.error(`[delivery] 恢复 ${uid} 的排队消息失败:`, err);
      }
    }

    // Build media context for CLI
    let mediaContext = '';
    if (media && media.length > 0) {
      const mediaInfo = media.map(m => {
        const typeNames: Record<string, string> = { image: '图片', file: '文件', video: '视频' };
        return `${typeNames[m.type] || '媒体'}: ${m.fileName} (${m.path})`;
      });
      mediaContext = `\n\n[收到媒体文件]\n${mediaInfo.join('\n')}`;
    }

    // ── /command ──
    if (trimmed.startsWith('/')) {
      await this.handleSlash(uid, trimmed, taskGeneration);
      return;
    }

    // ── Parse: @tool1>tool2 chain, @tool single, >> relay, plain text ──

    // Pattern: @tool1>tool2 prompt  →  chain: tool1 processes, output feeds tool2
    const chainMatch = trimmed.match(/^@(\w+)>(\w+)\s+([\s\S]+)$/);
    if (chainMatch) {
      const t1 = TOOL_ALIASES[chainMatch[1].toLowerCase()];
      const t2 = TOOL_ALIASES[chainMatch[2].toLowerCase()];
      const prompt = chainMatch[3].trim();
      if (t1 && t2 && this.registry.isAvailable(t1) && this.registry.isAvailable(t2)) {
        const busy = [t1, t2].find(t => this.active.has(`${uid}:${t}`));
        if (busy) { await this.ilink.sendText(uid, `${busy} 在忙`); return; }
        await this.chain(uid, t1, t2, prompt + mediaContext, media, taskGeneration);
        return;
      }
    }

    // Pattern: >> prompt  →  relay: prepend last response as context
    if (trimmed.startsWith('>>')) {
      const rest = trimmed.substring(2).trim();
      const prev = this.lastResponse.get(uid);
      if (!prev) {
        await this.ilink.sendText(uid, '没有上一条回复可接力');
        return;
      }
      const atRelayMatch = rest.match(/^@(\w+)[\s：:]\s*([\s\S]+)$/);
      const prompt = atRelayMatch ? atRelayMatch[2].trim() : rest;
      const toolName = this.getCli(uid, rest, refText);
      this.sessions.update(uid, { defaultTool: toolName });
      if (this.active.has(`${uid}:${toolName}`)) { await this.ilink.sendText(uid, `${toolName} 在忙`); return; }
      const fullPrompt = `以下是 ${prev.tool} 的输出:\n\n${prev.text}\n\n---\n\n${prompt}${mediaContext}`;
      await this.exec(uid, toolName, fullPrompt, media, taskGeneration);
      return;
    }

    // ── @mention 合法性校验 ──
    const atMatch = trimmed.match(/^@(\w+)(?:[\s：:]\s*([\s\S]+))?$/);
    if (atMatch && !TOOL_ALIASES[atMatch[1].toLowerCase()]) {
      await this.ilink.sendText(uid, `未知终端: @${atMatch[1]}\n可用: ${Object.keys(TOOL_ALIASES).join(', ')}`);
      return;
    }

    const toolName = this.getCli(uid, trimmed, refText);

    // ── If a tool is waiting for AskUser reply, resolve it before normal execution ──
    const pendingKey = `${uid}:${toolName}`;
    const pending = this.pendingQuestions.get(pendingKey);
    if (pending && trimmed) {
      clearTimeout(pending.timeout);
      this.pendingQuestions.delete(pendingKey);
      pending.resolve(trimmed);
      return;
    }

    // ── getCli 决定终端，立即切换 defaultTool ──
    this.sessions.update(uid, { defaultTool: toolName });

    if (!this.registry.isAvailable(toolName)) {
      await this.ilink.sendText(uid, `"${toolName}" 不可用\n可用: ${this.registry.getAvailableNames().join(', ')}`);
      return;
    }

    // @tool 无 prompt → 仅切换，确认后返回
    if (atMatch && !atMatch[2]) {
      await this.ilink.sendText(uid, `已切换到 ${toolName}`);
      return;
    }

    if (this.active.has(`${uid}:${toolName}`)) { await this.ilink.sendText(uid, `${toolName} 在忙`); return; }

    const prompt = atMatch ? atMatch[2].trim() : trimmed;
    const combined = [prompt, refText].filter(Boolean).join('\n\n') + mediaContext;
    await this.exec(uid, toolName, combined, media, taskGeneration);
  }

  // ─── /command → ALL are commands, never pass through ────

  private async handleSlash(uid: string, text: string, taskGeneration?: number): Promise<boolean> {
    const parts = text.substring(1).split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(' ').trim();
    const settings = this.sessions.get(uid);
    const reply = (msg: string) => this.ilink.sendText(uid, msg);

    switch (cmd) {
      // ═══════════════════════════════════════════
      // 通用
      // ═══════════════════════════════════════════

      case 'help': case 'h':
        await reply([
          '=== cli-in-wechat 命令 ===',
          '',
          '— 设置 —',
          '/status  查看所有配置',
          '/models  查看可用模型（带编号）；/models update 联网同步目录',
          '/model [编号|名]  选模型；/model 查看当前；/model default 回默认',
          '/mode <auto|safe|plan|full>  权限',
          '/effort <low|med|high|xhigh|max>  深度',
          '/turns <数>  最大轮次',
          '/budget <$>  预算(off=无限)',
          '/dir <路径>  工作目录',
          '/system <词>  追加系统提示',
          '/tools <列表>  允许工具',
          '/notool <列表>  禁用工具',
          '/verbose  已弃用(Kimi 新版无 --verbose)',
          '/bare  跳过配置加载',
          '/adddir <路径>  额外目录',
          '/name <名>  会话命名',
          '/sandbox <ro|write|full>  沙箱',
          '/search  web搜索(Codex)',
          '/ephemeral  临时模式(Codex)',
          '/profile <名>  配置(Codex)',
          '/approval <模式>  审批(Gemini)',
          '/include <目录>  上下文(Gemini)',
          '/ext <名>  扩展(Gemini)',
          '/thinking  已弃用(Kimi 新版无 --thinking)',
          '/thoughts  显示AI思考内容',
          '/msgmode <verbose|normal|compact|default>  消息详细度',
          '/summarizer [on|off|style <名>]  活动摘要服务，默认开启，超页时改发一页散文',
          '',
          '— 操作 —',
          '/diff  查看git差异',
          '/commit  创建git提交',
          '/review  代码审查',
          '/plan [描述]  规划模式/制定计划',
          '/init  创建项目配置文件',
          '/files  列出目录结构',
          '/compact  压缩上下文(清session)',
          '/stats  使用统计（/cost /usage 同义）',
          '/context  会话token统计(pi)',
          '/send <文件路径>  发送文件到微信',
          '',
          '— 会话 —',
          '/new  新会话',
          '/clear  清除所有',
          '/cancel  取消任务',
          '/history  回看 pi 最近 5 条正文（/history more 继续往前）',
          '/fork  分支当前会话',
          '/resume  查看保存的会话；/resume <编号> 恢复',
          '/session  查看当前会话 ID；/session set <id> 接续指定会话（/continue 同义）',
          '',
          '— 快捷 —',
          '/yolo  auto+effort max',
          '/fast  effort low',
          '/reset  重置所有设置',
          '/cc /cx /gm /km /oc /pi  切工具',
          '',
          '— 发消息 —',
          '@claude/@codex/@gemini/@kimi/@opencode/@pi  指定工具',
          '>>  接力(传上条结果)',
          '@tool1>tool2  链式调用',
        ].join('\n'));
        return true;

      case 'summarizer': {
        await this.handleSummarizerCommand(uid, arg);
        return true;
      }

      case 'status': case 'st': {
        const def = settings.defaultTool || this.config.defaultTool;
        const currentMsgMode = this.normalizeMsgMode(settings.msgMode);
        const defaultMsgMode = this.getDefaultMsgMode();
        const sids = Object.entries(settings.sessionIds).map(([k, v]) => `${k}:${String(v).substring(0, 8)}`).join(' ') || '无';
        const lines = [
          `工具: ${def}`,
          `模式: ${settings.mode}`,
          `effort: ${settings.effort}`,
          `model: ${settings.model || '默认'}`,
          `turns: ${settings.maxTurns}`,
          `budget: ${settings.maxBudget > 0 ? '$' + settings.maxBudget : '无限'}`,
          `sandbox: ${settings.sandbox || '无'}`,
          `search: ${settings.search ? 'ON' : 'OFF'}`,
          `msgMode: ${currentMsgMode} (默认: ${defaultMsgMode})`,
          `thoughts: ${settings.showThoughts ? 'ON' : 'OFF'}`,
          `cliVerbose: ${settings.verbose ? 'ON' : 'OFF'} (Kimi)`,
          `system: ${settings.systemPrompt ? settings.systemPrompt.substring(0, 40) + '...' : '无'}`,
          `dir: ${settings.workDir || this.config.workDir}`,
          `会话: ${sids}`,
          `可用: ${this.registry.getAvailableNames().join(', ')}`,
        ];
        const getDeliveryStatus = (this.ilink as ILinkClient & {
          getDeliveryStatus?: (userId: string) => {
            quota: { sentItems: number; remainingItems: number; maxItemsPerWindow: number; rateBackoffUntil: number };
            pending: unknown[];
            failed: unknown[];
          };
        }).getDeliveryStatus;
        if (getDeliveryStatus) {
          const delivery = getDeliveryStatus.call(this.ilink, uid);
          const backoff = delivery.quota.rateBackoffUntil > Date.now() ? 'backoff' : 'ready';
          lines.push(`delivery: pending=${delivery.pending.length} failed=${delivery.failed.length} sent=${delivery.quota.sentItems}/${delivery.quota.maxItemsPerWindow} remaining=${delivery.quota.remainingItems} ${backoff}`);
        }
        await reply(lines.join('\n'));
        return true;
      }

      case 'context': case 'ctx': {
        // Session-level runtime stats (window occupancy, cumulative tokens/cost,
        // cache hit rate) — pi only. Footer already shows per-run usage.
        const tool = settings.defaultTool || this.config.defaultTool;
        const adapter = this.registry.get(tool);
        const hook = adapter?.getContext;
        if (!adapter || !hook) {
          await reply(`${adapter?.displayName || tool} 不支持会话统计（目前仅 pi 提供）`);
          return true;
        }
        const ctx = hook.call(adapter);
        if (!ctx || !ctx.totals) {
          await reply(`当前没有活跃的 pi 会话——重启后先跑一轮对话，/context 才有数据。`);
          return true;
        }
        const lines: string[] = [`会话统计 (${adapter.displayName})`];
        lines.push(`session: ${ctx.sessionId ? ctx.sessionId.substring(0, 8) : '-'}`);
        if (ctx.window) {
          const w = ctx.window;
          const occ = w.tokens !== null && w.tokens !== undefined ? formatTokens(w.tokens) : '未知';
          const pct = w.percent !== null && w.percent !== undefined ? `${w.percent.toFixed(1)}%` : '未知';
          lines.push(`窗口: ${occ} / ${formatTokens(w.contextWindow)} (${pct})`);
        }
        const t = ctx.totals;
        lines.push(`累计 token: in ${formatTokens(t.input)} · out ${formatTokens(t.output)} · cacheR ${formatTokens(t.cacheRead)} · cacheW ${formatTokens(t.cacheWrite)}`);
        lines.push(`累计成本: $${t.cost.toFixed(4)}`);
        const sent = t.cacheRead + t.cacheWrite + t.input;
        if (sent > 0) lines.push(`缓存命中率(累计): ${Math.round((t.cacheRead / sent) * 100)}%`);
        if (ctx.messages) {
          const m = ctx.messages;
          lines.push(`消息: user ${m.user} / asst ${m.assistant} / toolCall ${m.toolCalls} / toolResult ${m.toolResults}`);
        }
        await reply(lines.join('\n'));
        return true;
      }

      case 'history': case 'hist': {
        const tool = settings.defaultTool || this.config.defaultTool;
        const adapter = this.registry.get(tool);
        const hook = adapter?.getTextHistory;
        if (!adapter || typeof hook !== 'function') {
          await reply(`${adapter?.displayName || tool} 不支持历史回看（目前仅 pi 提供）`);
          return true;
        }
        // /history restarts at the newest reply; /history more walks strictly
        // older than the oldest reply of the previous page.
        const more = /^(more|\+)$/i.test(arg.trim());
        const beforeId = more ? this.historyCursor.get(uid) : undefined;
        if (!more) this.historyCursor.delete(uid);

        let page: import('../adapters/base.js').TextHistoryPage;
        try {
          page = await hook.call(adapter, {
            sessionId: settings.sessionIds[tool],
            workDir: settings.workDir || this.config.workDir,
            limit: HISTORY_PAGE_SIZE,
            beforeId,
          });
        } catch (err) {
          await reply(`读取历史失败: ${(err as Error).message}`);
          return true;
        }

        if (page.items.length === 0) {
          await reply(beforeId ? '没有更早的正文' : '还没有 pi 的回复正文');
          return true;
        }

        this.historyCursor.set(uid, page.items[0].id);
        const blocks = page.items.map((item, i) => {
          const stamp = item.time > 0 ? ` · ${formatHistoryStamp(item.time)}` : '';
          return `#${i + 1}${stamp}\n${item.text}`;
        });
        const tail = page.hasMore
          ? `— ${adapter.displayName} | 还有更早的 | /history more`
          : `— ${adapter.displayName} | 已到最早`;
        await reply(`${blocks.join('\n\n')}\n\n${tail}`);
        return true;
      }

      case 'models': {
        // Adapters that can enumerate models (e.g. pi via ModelRuntime) serve the
        // list themselves; otherwise keep the existing `opencode models` behavior.
        const modelsTool = settings.defaultTool || this.config.defaultTool;
        const modelsAdapter = this.registry.get(modelsTool);
        const printModels = async (models: string[], note?: string) => {
          if (models.length === 0) {
            await reply('没有可用的模型');
            return;
          }
          const current = (settings.model || '').trim();
          const lines = models.map((m, i) => `${m === current ? '✨' : ' '} ${i + 1}. ${m}`);
          const tail = note ? `\n\n${note}` : '';
          await reply(`可用模型 (${models.length}个):\n${lines.join('\n')}${tail}`);
        };
        // /models update pulls the provider catalog from the network, then prints it.
        // A failed sync still shows the local list so the command never dead-ends.
        if (/^(update|net|刷新)$/i.test(arg)) {
          if (!modelsAdapter?.syncModels) {
            await reply(`${modelsAdapter?.displayName || modelsTool} 无法同步模型目录`);
            return true;
          }
          try {
            const synced = await modelsAdapter.syncModels();
            await printModels(synced, '已联网同步模型目录');
          } catch (err) {
            await reply(`目录同步失败: ${(err as Error).message}`);
            if (modelsAdapter.listModels) {
              try {
                await printModels(await modelsAdapter.listModels(), '以上为本地缓存，未联网更新');
              } catch {
                // The sync error is already reported; nothing left to say.
              }
            }
          }
          return true;
        }
        if (modelsAdapter?.listModels) {
          try {
            const models = await modelsAdapter.listModels();
            await printModels(models, '回复 /model <编号> 选择；目录陈旧时用 /models update 联网同步');
          } catch (err) {
            await reply(`获取模型列表失败: ${(err as Error).message}`);
          }
          return true;
        }
        try {
          const stdout = execSync('opencode models', {
            encoding: 'utf-8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const models = stdout.trim().split(/\r?\n/).filter(Boolean);
          await reply(models.length > 0 ? `可用模型 (${models.length}个):\n${models.join('\n')}` : '没有可用的模型');
        } catch (err) {
          await reply(`获取模型列表失败: ${(err as Error).message}`);
        }
        return true;
      }

      case 'new': case 'n':
        this.sessions.clearSession(uid);
        this.historyCursor.delete(uid);
        this.summarizerNoticeSent.delete(uid);
        await reply('新会话');
        return true;

      case 'cancel': case 'c': {
        const tasks = [...this.active.entries()].filter(([k]) => k.startsWith(`${uid}:`));
        if (tasks.length > 0) {
          const seen = new Set<AbortController>();
          tasks.forEach(([k, t]) => { if (!seen.has(t.abort)) { seen.add(t.abort); t.abort.abort(); } this.active.delete(k); });
          await reply(`已取消 ${[...new Set(tasks.map(([, t]) => t.tool))].join(', ')}`);
        } else { await reply('无任务'); }
        return true;
      }

      case 'model': case 'm':
        // No argument: show the current model (reset moved to /model default).
        if (!arg.trim()) {
          await reply(settings.model ? `model → ${settings.model}` : 'model → 默认（未设置）');
          return true;
        }
        // A pure number indexes the current tool's live list, so it never resolves
        // against a list printed earlier or another tool's models.
        if (/^\d+$/.test(arg.trim())) {
          const pickTool = settings.defaultTool || this.config.defaultTool;
          const pickAdapter = this.registry.get(pickTool);
          if (!pickAdapter?.listModels) {
            await reply(`${pickAdapter?.displayName || pickTool} 不支持编号选择，用 /model <完整名>`);
            return true;
          }
          let models: string[];
          try {
            models = await pickAdapter.listModels();
          } catch (err) {
            await reply(`获取模型列表失败: ${(err as Error).message}`);
            return true;
          }
          const pick = models[parseInt(arg.trim(), 10) - 1];
          if (!pick) {
            await reply(models.length > 0 ? `无效编号，范围 1-${models.length}` : '没有可用的模型');
            return true;
          }
          this.sessions.update(uid, { model: pick });
          await reply(`model → ${pick}`);
          return true;
        }
        const model = this.normalizeModelArg(arg);
        if (!model) {
          this.sessions.update(uid, { model: '' });
          await reply('model → 默认');
        } else {
          this.sessions.update(uid, { model });
          await reply(`model → ${model}`);
        }
        return true;

      case 'mode': {
        const modes: Record<string, string> = { auto: 'auto', safe: 'safe', plan: 'plan', full: 'full' };
        const v = modes[arg.toLowerCase()];
        if (!v) { await reply('/mode <auto|safe|plan|full>\nauto=最高权限 safe=需确认 plan=只读 full=pi专属(工具交给pi设置)'); return true; }
        // full 是 pi 专属档：其他工具收到 full 时静默按 auto 存储，避免 claude/codex
        // 对未知 mode 走默认权限而出现比 auto 更弱的隐性降级。
        const tool = settings.defaultTool || this.config.defaultTool;
        const effective = (v === 'full' && tool !== 'pi') ? 'auto' : v;
        this.sessions.update(uid, { mode: effective as any });
        const desc: Record<string, string> = {
          auto: 'AUTO\nClaude: --dangerously-skip-permissions\nCodex: --yolo\nGemini: --approval-mode yolo\nKimi: -p (自带auto)\nPi: 全部内置工具(read/bash/edit/write)',
          safe: 'SAFE\nClaude: 默认权限\nCodex: --sandbox workspace-write\nGemini: --approval-mode default\nKimi: -p 恒auto (/mode 对Kimi无效)\nPi: 只读工具(read/grep/find/ls)',
          plan: 'PLAN\nClaude: --permission-mode plan\nCodex: --sandbox read-only\nGemini: --approval-mode plan\nKimi: -p 不支持plan (恒auto)\nPi: 不支持plan (按safe处理)',
          full: 'FULL\nPi: 工具集交给 pi settings(defaultTools + 全部扩展/自定义工具)\n其他工具: full 等同 auto',
        };
        await reply(desc[effective]);
        return true;
      }

      case 'dir': case 'cd':
        if (!arg) { await reply(`当前: ${settings.workDir || this.config.workDir}`); return true; }
        this.sessions.update(uid, { workDir: arg });
        await reply(`dir → ${arg}`);
        return true;

      case 'system': case 'sys':
        if (!arg || arg === 'clear' || arg === 'reset') {
          this.sessions.update(uid, { systemPrompt: '' });
          await reply('system prompt → 清除');
        } else {
          this.sessions.update(uid, { systemPrompt: arg });
          await reply(`system prompt → ${arg.substring(0, 60)}...`);
        }
        return true;

      // ═══════════════════════════════════════════
      // Claude Code
      // ═══════════════════════════════════════════

      case 'effort': case 'e': {
        const map: Record<string, string> = {
          min: 'low', low: 'low', med: 'medium', medium: 'medium', high: 'high',
          xhigh: 'xhigh', xh: 'xhigh', max: 'max',
          '1': 'low', '2': 'low', '3': 'medium', '4': 'high', '5': 'max',
        };
        const v = map[arg.toLowerCase()];
        if (!v) { await reply(`当前: ${settings.effort}\n/effort <low|med|high|xhigh|max>`); return true; }
        this.sessions.update(uid, { effort: v });
        await reply(`effort → ${v}`);
        return true;
      }

      case 'turns': case 't': {
        const n = parseInt(arg);
        if (!n || n < 1) { await reply(`当前: ${settings.maxTurns}\n/turns <数字>`); return true; }
        this.sessions.update(uid, { maxTurns: n });
        await reply(`turns → ${n}`);
        return true;
      }

      case 'budget': case 'b':
        if (!arg || arg === 'off' || arg === '0') {
          this.sessions.update(uid, { maxBudget: 0 });
          await reply('budget → 无限');
        } else {
          const v = parseFloat(arg);
          if (isNaN(v)) { await reply('/budget <美元> 或 /budget off'); return true; }
          this.sessions.update(uid, { maxBudget: v });
          await reply(`budget → $${v}`);
        }
        return true;

      case 'tools':
        if (!arg || arg === 'reset') {
          this.sessions.update(uid, { allowedTools: '' });
          await reply('allowedTools → 全部');
        } else {
          this.sessions.update(uid, { allowedTools: arg });
          await reply(`allowedTools → ${arg}`);
        }
        return true;

      case 'notool':
        if (!arg || arg === 'reset') {
          this.sessions.update(uid, { disallowedTools: '' });
          await reply('disallowedTools → 无');
        } else {
          this.sessions.update(uid, { disallowedTools: arg });
          await reply(`disallowedTools → ${arg}`);
        }
        return true;

      case 'verbose': case 'v': {
        // Capture the new value first: update() mutates the live `settings` object,
        // so reading settings.verbose after update() would report the opposite state.
        const v = !settings.verbose;
        this.sessions.update(uid, { verbose: v });
        await reply(`verbose(Kimi CLI) → ${v ? 'ON' : 'OFF'}`);
        return true;
      }

      // ═══════════════════════════════════════════
      // Codex
      // ═══════════════════════════════════════════

      case 'sandbox': case 'sb': {
        const aliases: Record<string, string> = {
          ro: 'read-only', 'read-only': 'read-only', readonly: 'read-only',
          ws: 'workspace-write', 'workspace-write': 'workspace-write', write: 'workspace-write',
          full: 'danger-full-access', 'danger-full-access': 'danger-full-access', danger: 'danger-full-access',
          off: '', reset: '',
        };
        const v = aliases[arg.toLowerCase()];
        if (v === undefined) { await reply(`当前: ${settings.sandbox || '无'}\n/sandbox <read-only|write|full|off>`); return true; }
        this.sessions.update(uid, { sandbox: v });
        await reply(v ? `sandbox → ${v}` : 'sandbox → OFF (yolo)');
        return true;
      }

      case 'search': {
        const v = !settings.search;
        this.sessions.update(uid, { search: v });
        await reply(`search → ${v ? 'ON' : 'OFF'}`);
        return true;
      }

      case 'ephemeral': {
        const v = !settings.ephemeral;
        this.sessions.update(uid, { ephemeral: v });
        await reply(`ephemeral → ${v ? 'ON' : 'OFF'}`);
        return true;
      }

      case 'profile':
        if (!arg) { await reply(`当前: ${settings.profile || '无'}\n/profile <名称> 或 /profile reset`); return true; }
        this.sessions.update(uid, { profile: arg === 'reset' ? '' : arg });
        await reply(arg === 'reset' ? 'profile → 默认' : `profile → ${arg}`);
        return true;

      // ═══════════════════════════════════════════
      // Kimi Code
      // ═══════════════════════════════════════════

      case 'thinking': {
        const v = !settings.thinking;
        this.sessions.update(uid, { thinking: v });
        await reply(`thinking → ${v ? 'ON (深度思考)' : 'OFF'}`);
        return true;
      }

      case 'thoughts': {
        const newValue = !settings.showThoughts;
        this.sessions.update(uid, { showThoughts: newValue });
        await reply(`thoughts → ${newValue ? '已开启 (将显示AI思考)' : '已关闭'}`);
        return true;
      }

      case 'msgmode': {
        const defaultMode = this.getDefaultMsgMode();
        const currentMode = this.normalizeMsgMode(settings.msgMode);
        const highRiskNow = currentMode === 'verbose' && !!settings.showThoughts;
        const warning = '⚠️ 警告: 高频交互任务（如浏览器操作）不建议同时开启 /thoughts + /msgmode verbose，可能触发 iLink 限流，通常约 2-3 分钟恢复。';
        const modes: Record<string, MsgMode> = {
          verbose: 'verbose',
          detailed: 'verbose',
          normal: 'normal',
          compact: 'compact',
          simple: 'compact',
        };
        if (!arg) {
          await reply([
            `当前: ${currentMode}`,
            `默认: ${defaultMode}`,
            '/msgmode <verbose|normal|compact|default>',
            '',
            'verbose - 流式显示文本 + Activity(含摘要)',
            'normal  - 流式显示文本，Activity仅在最终结果展示',
            'compact - 仅显示最终结果',
            '',
            '(思考内容由 /thoughts 控制)',
            '',
            warning,
            `当前风险: ${highRiskNow ? '高' : '正常'}`,
          ].join('\n'));
          return true;
        }

        const lower = arg.toLowerCase();
        if (lower === 'default' || lower === 'reset') {
          this.sessions.update(uid, { msgMode: defaultMode });
          const risk = defaultMode === 'verbose' && !!settings.showThoughts ? '高' : '正常';
          await reply(`msgmode: ${currentMode} → ${defaultMode}\n当前: ${defaultMode} | 默认: ${defaultMode}\n当前风险: ${risk}\n\n${warning}`);
          return true;
        }

        const v = modes[lower];
        if (!v) {
          await reply(`无效 msgmode: ${arg}\n当前: ${currentMode}\n默认: ${defaultMode}\n/msgmode <verbose|normal|compact|default>`);
          return true;
        }

        this.sessions.update(uid, { msgMode: v });
        const desc: Record<MsgMode, string> = {
          verbose: '流式显示文本 + Activity(含摘要)',
          normal: '流式显示文本，Activity仅在最终结果展示',
          compact: '仅显示最终结果',
        };
        const highRisk = v === 'verbose' && !!settings.showThoughts;
        await reply([
          `msgmode: ${currentMode} → ${v}`,
          `当前: ${v} | 默认: ${defaultMode}`,
          `当前风险: ${highRisk ? '高' : '正常'}`,
          '',
          desc[v],
          '',
          '(思考内容由 /thoughts 控制)',
          ...(highRisk ? ['', warning] : []),
        ].join('\n'));
        return true;
      }

      // ═══════════════════════════════════════════
      // Gemini
      // ═══════════════════════════════════════════

      case 'approval': {
        const modes: Record<string, string> = { default: 'default', auto_edit: 'auto_edit', yolo: 'yolo', plan: 'plan' };
        const v = modes[arg.toLowerCase()];
        if (!v) { await reply(`当前: ${settings.approvalMode || 'yolo'}\n/approval <default|auto_edit|yolo|plan>`); return true; }
        this.sessions.update(uid, { approvalMode: v });
        await reply(`approval-mode → ${v}`);
        return true;
      }

      case 'include': case 'inc':
        if (!arg || arg === 'reset') {
          this.sessions.update(uid, { includeDirs: '' });
          await reply('include dirs → 清除');
        } else {
          this.sessions.update(uid, { includeDirs: arg });
          await reply(`include dirs → ${arg}`);
        }
        return true;

      case 'ext': case 'extensions':
        if (!arg || arg === 'reset') {
          this.sessions.update(uid, { extensions: '' });
          await reply('extensions → 默认');
        } else {
          this.sessions.update(uid, { extensions: arg });
          await reply(`extensions → ${arg}`);
        }
        return true;

      // ═══════════════════════════════════════════
      // 快捷组合
      // ═══════════════════════════════════════════

      case 'yolo':
        this.sessions.update(uid, { mode: 'auto', effort: 'max' } as any);
        await reply('YOLO: mode=auto + effort=max');
        return true;

      case 'fast':
        this.sessions.update(uid, { effort: 'low' });
        await reply('effort → low (快速模式)');
        return true;

      case 'reset':
        this.sessions.update(uid, {
          mode: 'auto', effort: 'high', model: '', maxTurns: 100, maxBudget: 0,
          allowedTools: '', disallowedTools: '', verbose: false, sandbox: '',
          search: false, systemPrompt: '', workDir: '', bare: false, addDir: '',
          sessionName: '', ephemeral: false, profile: '', approvalMode: '',
          includeDirs: '', extensions: '', showThoughts: false, msgMode: this.getDefaultMsgMode(),
        } as any);
        this.historyCursor.delete(uid);
        this.summarizerNoticeSent.delete(uid);
        await reply('所有设置已重置');
        return true;

      // ═══════════════════════════════════════════
      // Claude 额外
      // ═══════════════════════════════════════════

      case 'bare': {
        const v = !settings.bare;
        this.sessions.update(uid, { bare: v } as any);
        await reply(`bare → ${v ? 'ON (跳过配置加载)' : 'OFF'}`);
        return true;
      }

      case 'adddir': case 'add-dir':
        if (!arg) { await reply(`当前: ${(settings as any).addDir || '无'}\n/adddir <路径>`); return true; }
        this.sessions.update(uid, { addDir: arg } as any);
        await reply(`add-dir → ${arg}`);
        return true;

      case 'name':
        if (!arg) { await reply(`当前: ${(settings as any).sessionName || '无'}\n/name <名称>`); return true; }
        this.sessions.update(uid, { sessionName: arg } as any);
        await reply(`session name → ${arg}`);
        return true;

      // ═══════════════════════════════════════════
      // 操作类 (转化为 prompt 发给当前工具)
      // ═══════════════════════════════════════════

      // No aliases: `/summarize` read as the activity summarizer, which is a different
      // command one letter away.
      case 'compact': {
        // Clear session + start fresh with summary instruction
        this.sessions.clearSession(uid);
        this.historyCursor.delete(uid);
        this.summarizerNoticeSent.delete(uid);
        await reply('会话已压缩 (新session, 旧上下文已清除)');
        return true;
      }

      case 'diff': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (this.registry.isAvailable(tool)) {
          await this.exec(uid, tool, arg || 'Show the current git diff of uncommitted changes. Be concise.', undefined, taskGeneration);
        }
        return true;
      }

      case 'commit': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (this.registry.isAvailable(tool)) {
          await this.exec(uid, tool, arg || 'Create a git commit for all staged changes with an appropriate commit message.', undefined, taskGeneration);
        }
        return true;
      }

      case 'review': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (this.registry.isAvailable(tool)) {
          await this.exec(uid, tool, arg || 'Review the current code changes (git diff) and provide feedback on quality, bugs, and improvements.', undefined, taskGeneration);
        }
        return true;
      }

      case 'init': {
        const tool = settings.defaultTool || this.config.defaultTool;
        const file = tool === 'codex' ? 'AGENTS.md' : tool === 'gemini' ? 'GEMINI.md' : 'CLAUDE.md';
        if (this.registry.isAvailable(tool)) {
          await this.exec(uid, tool, arg || `Analyze this project and create a ${file} configuration file with appropriate instructions.`, undefined, taskGeneration);
        }
        return true;
      }

      case 'fork': case 'branch': {
        // Fork = clear session ID so next call doesn't --resume
        const tool = settings.defaultTool || this.config.defaultTool;
        this.sessions.clearSession(uid, tool);
        this.historyCursor.delete(uid);
        await reply(`已 fork ${tool} 会话 (下次消息开始新分支)`);
        return true;
      }

      case 'cost': case 'usage': case 'stats': {
        const last = this.lastResponse.get(uid);
        if (last) {
          await reply(`上次回复:\n工具: ${last.tool}\n长度: ${last.text.length} 字符`);
        } else {
          await reply('暂无回复记录');
        }
        return true;
      }

      case 'files': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (this.registry.isAvailable(tool)) {
          await this.exec(uid, tool, 'List all files in the current working directory. Show the tree structure concisely.', undefined, taskGeneration);
        }
        return true;
      }

      case 'send': {
        if (!arg) {
          await reply('/send <文件路径>\n发送本地文件到微信');
          return true;
        }
        try {
          const filePath = arg.trim();
          const { existsSync } = await import('node:fs');
          if (!existsSync(filePath)) {
            await reply(`文件不存在: ${filePath}`);
            return true;
          }
          const ext = filePath.split('.').pop()?.toLowerCase();
          if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext || '')) {
            await this.ilink.sendImage(uid, filePath);
            await reply(`已发送图片: ${filePath}`);
          } else if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext || '')) {
            await this.ilink.sendVideo(uid, filePath);
            await reply(`已发送视频: ${filePath}`);
          } else {
            await this.ilink.sendFile(uid, filePath);
            await reply(`已发送文件: ${filePath}`);
          }
        } catch (err) {
          await reply(`发送失败: ${(err as Error).message}`);
        }
        return true;
      }

      case 'plan': {
        if (arg) {
          // /plan <description> → send plan request to tool
          const tool = settings.defaultTool || this.config.defaultTool;
          if (this.registry.isAvailable(tool)) {
            await this.exec(uid, tool, `Create a detailed plan for: ${arg}. Only plan, do not execute.`, undefined, taskGeneration);
          }
        } else {
          // /plan with no args → switch to plan mode
          this.sessions.update(uid, { mode: 'plan' } as any);
          await reply('PLAN mode ON');
        }
        return true;
      }

      case 'continue': {
        // Alias for /resume
        const sids = Object.entries(settings.sessionIds);
        if (sids.length === 0) {
          await reply('无活跃会话，用 /resume 浏览历史');
        } else {
          const lines = sids.map(([k, v]) => `${k}: ${String(v).substring(0, 12)}...`);
          await reply(`活跃会话:\n${lines.join('\n')}\n\n/resume 浏览所有历史`);
        }
        return true;
      }

      case 'clear': {
        this.sessions.clearSession(uid);
        this.lastResponse.delete(uid);
        this.historyCursor.delete(uid);
        this.summarizerNoticeSent.delete(uid);
        await reply('已清除所有会话和历史');
        return true;
      }

      case 'session': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (arg.startsWith('set ')) {
          const id = arg.substring(4).trim();
          this.sessions.setSession(uid, tool, id);
          this.historyCursor.delete(uid);
          await reply(`${tool} session → ${id}\n下条消息将 --resume 此会话`);
        } else {
          const sids = Object.entries(settings.sessionIds);
          const lines = sids.length > 0
            ? sids.map(([k, v]) => `${k}: ${v}`).join('\n')
            : '(无活跃会话)';
          await reply(`活跃会话:\n${lines}\n\n/session set <id> 手动设置\n/resume 浏览所有历史会话`);
        }
        return true;
      }

      case 'resume': case 'sessions': {
        const tool = settings.defaultTool || this.config.defaultTool;
        if (arg) {
          // /resume <number> → pick from list, or /resume <uuid> → direct set
          const num = parseInt(arg);
          if (!isNaN(num) && this._lastSessionList) {
            const pick = this._lastSessionList[num - 1];
            if (pick) {
              this.sessions.setSession(uid, tool, pick.id);
              this.historyCursor.delete(uid);
              await reply(`已恢复 ${tool} 会话:\n${pick.summary}\n\nID: ${pick.id}`);
            } else {
              await reply(`无效编号，范围 1-${this._lastSessionList.length}`);
            }
          } else {
            // Treat as UUID
            this.sessions.setSession(uid, tool, arg.trim());
            this.historyCursor.delete(uid);
            await reply(`${tool} session → ${arg.trim()}`);
          }
          return true;
        }
        // List all sessions for current tool
        const list = await this.listSessions(tool, settings.workDir || this.config.workDir);
        if (list.length === 0) {
          await reply(`${tool} 没有历史会话`);
          return true;
        }
        this._lastSessionList = list;
        const lines = list.map((s, i) =>
          `${i + 1}. ${s.date} ${s.summary}\n   ${s.id}`
        );
        await reply(`${tool} 历史会话 (最近${list.length}条):\n\n${lines.join('\n\n')}\n\n回复 /resume <编号> 恢复`);
        return true;
      }

      // ═══════════════════════════════════════════
      // 不适用于微信的命令 (给出说明)
      // ═══════════════════════════════════════════

      case 'vim': case 'theme': case 'color': case 'terminal-setup':
      case 'keybindings': case 'chrome': case 'ide': case 'stickers':
      case 'mobile': case 'ios': case 'android': case 'exit': case 'quit':
      case 'login': case 'logout': case 'doctor': case 'upgrade':
      case 'think-back': case 'thinkback':
      case 'output-style': case 'extra-usage': case 'rate-limit-options':
      case 'install-github-app': case 'install-slack-app':
      case 'setup-default-sandbox': case 'sandbox-add-read-dir':
      case 'collab': case 'realtime': case 'personality':
      case 'title': case 'statusline': case 'footer': case 'shortcuts':
      case 'setup-github': case 'remote-env': case 'reload-plugins':
      case 'debug-config':
        await reply(`/${cmd} 仅在本地终端可用，不适用于微信`);
        return true;

      // ═══════════════════════════════════════════
      // 工具切换
      // ═══════════════════════════════════════════

      case 'claude': case 'cc':
        this.sessions.update(uid, { defaultTool: 'claude' }); await reply('→ claude'); return true;
      case 'codex': case 'cx':
        this.sessions.update(uid, { defaultTool: 'codex' }); await reply('→ codex'); return true;
      case 'gemini': case 'gm':
        this.sessions.update(uid, { defaultTool: 'gemini' }); await reply('→ gemini'); return true;
      case 'kimi': case 'km':
        this.sessions.update(uid, { defaultTool: 'kimi' }); await reply('→ kimi'); return true;
      case 'opencode': case 'oc':
        this.sessions.update(uid, { defaultTool: 'opencode' }); await reply('→ opencode'); return true;
      case 'pi':
        this.sessions.update(uid, { defaultTool: 'pi' }); await reply('→ pi'); return true;

      // ═══════════════════════════════════════════
      // 未识别
      // ═══════════════════════════════════════════

      default:
        await reply(`未知命令: /${cmd}\n/help 查看所有命令`);
        return true;
    }
  }

  // ─── List historical sessions ───────────────────────────

  private async listSessions(tool: string, workDir: string): Promise<Array<{ id: string; date: string; summary: string }>> {
    try {
      // Claude: ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl
      // Codex: ~/.codex/sessions/YYYY/MM/DD/*.jsonl
      // OpenCode: uses 'opencode session list --format json'
      // Pi: SessionManager.list (async)
      let dir = '';
      if (tool === 'claude') {
        const encoded = workDir.replace(/[^a-zA-Z0-9]/g, '-');
        dir = join(homedir(), '.claude', 'projects', encoded);
      } else if (tool === 'codex') {
        dir = join(homedir(), '.codex', 'sessions');
        return this.listCodexSessions(dir);
      } else if (tool === 'opencode') {
        return this.listOpenCodeSessions(workDir);
      } else if (tool === 'pi') {
        return await this.listPiSessions(workDir);
      } else {
        return [];
      }

      const files = readdirSync(dir)
        .filter(f => f.endsWith('.jsonl'))
        .map(f => {
          const fullPath = join(dir, f);
          const id = f.replace('.jsonl', '');
          try {
            const stat = statSync(fullPath);
            const firstLines = readFileSync(fullPath, 'utf-8').split('\n').slice(0, 5);
            let summary = '(无摘要)';
            let date = stat.mtime.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-');
            for (const line of firstLines) {
              if (!line.trim()) continue;
              try {
                const obj = JSON.parse(line);
                if (obj.type === 'user' && obj.message?.content) {
                  let content = typeof obj.message.content === 'string'
                    ? obj.message.content
                    : obj.message.content.map((b: { text?: string }) => b.text || '').join('');
                  // 移除系统注入的提示
                  content = content.replace(/\n\n\[提示:.*?\]$/, '');
                  summary = content.substring(0, 60) + (content.length > 60 ? '...' : '');
                  if (obj.timestamp) {
                    const ts = new Date(obj.timestamp);
                    date = ts.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-');
                  }
                  break;
                }
              } catch { continue; }
            }
            return { id, date, summary, mtime: stat.mtime.getTime() };
          } catch {
            return { id, date: '', summary: '(读取失败)', mtime: 0 };
          }
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 15);

      return files.map(({ id, date, summary }) => ({ id, date, summary }));
    } catch {
      return [];
    }
  }

  private async listPiSessions(workDir: string): Promise<Array<{ id: string; date: string; summary: string }>> {
    try {
      // Dynamic import: pi is an optional dependency; machines without it get []
      // instead of a crash (isAvailable gates the /pi switch, but /resume is still
      // reachable after a config change).
      const { SessionManager } = await import('@earendil-works/pi-coding-agent');
      const sessions = await SessionManager.list(workDir);
      return sessions
        .slice()
        .sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime())
        .slice(0, 15)
        .map((s) => ({
          id: s.id,
          date: new Date(s.modified).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-'),
          // Strip the system-injected SEND_FILE hint (appended to every prompt by
          // runOnce) before building the summary — same as the Claude branch above.
          // Non-anchored + multiline: the hint body contains ']' itself, so match
          // lazily to the end of the marker line, then truncate.
          summary: ((s.firstMessage || '(无摘要)') as string)
            .replace(/\n?\n\[提示:[^\]]*\]\]?\s*$/m, '')
            .replace(/\s*\[提示:[^\]]*\]\]?\s*$/m, '')
            .substring(0, 60),
        }));
    } catch (err) {
      log.debug(`[pi] session list failed: ${(err as Error).message}`);
      return [];
    }
  }

  private listCodexSessions(baseDir: string): Array<{ id: string; date: string; summary: string }> {
    try {
      const results: Array<{ id: string; date: string; summary: string; mtime: number }> = [];
      const years = readdirSync(baseDir).filter(f => /^\d{4}$/.test(f));
      for (const year of years) {
        const months = readdirSync(join(baseDir, year)).filter(f => /^\d{2}$/.test(f));
        for (const month of months) {
          const days = readdirSync(join(baseDir, year, month)).filter(f => /^\d{2}$/.test(f));
          for (const day of days) {
            const dayDir = join(baseDir, year, month, day);
            const files = readdirSync(dayDir).filter(f => f.endsWith('.jsonl'));
            for (const f of files) {
              try {
                const stat = statSync(join(dayDir, f));
                const id = f.replace('.jsonl', '').replace('rollout-', '').substring(0, 40);
                results.push({
                  id: 'last', // codex uses --last for resume
                  date: `${year}-${month}-${day}`,
                  summary: f.replace('.jsonl', '').substring(0, 50),
                  mtime: stat.mtime.getTime(),
                });
              } catch { continue; }
            }
          }
        }
      }
      return results.sort((a, b) => b.mtime - a.mtime).slice(0, 10).map(({ id, date, summary }) => ({ id, date, summary }));
    } catch {
      return [];
    }
  }

  private listOpenCodeSessions(workDir: string): Array<{ id: string; date: string; summary: string }> {
    try {
      const stdout = execSync('opencode session list --format json -n 15', {
        cwd: workDir,
        encoding: 'utf-8',
        timeout: 5000,
      });
      const sessions = JSON.parse(stdout);
      return sessions.map((s: { id: string; title: string; updated: number }) => {
        const date = new Date(s.updated).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-');
        return {
          id: s.id,
          date,
          summary: s.title || '(无标题)',
        };
      });
    } catch (err) {
      log.debug(`[opencode] session list failed: ${(err as Error).message}`);
      return [];
    }
  }

  // ─── Chain: tool1 → tool2 ─────────────────────────────

  private async chain(
    uid: string,
    tool1: string,
    tool2: string,
    prompt: string,
    media?: DownloadedMedia[],
    taskGeneration?: number,
  ): Promise<void> {
    const adapter1 = this.registry.get(tool1);
    const adapter2 = this.registry.get(tool2);
    if (!adapter1 || !adapter2) return;

    const abort = new AbortController();
    this.active.set(`${uid}:${tool1}`, { abort, tool: `${tool1}>${tool2}` });
    this.active.set(`${uid}:${tool2}`, { abort, tool: `${tool1}>${tool2}` });
    const stopTyping = await this.ilink.startTyping(uid);
    const start = Date.now();

    try {
      // Step 1: run tool1
      log.debug(`[chain] step1: ${tool1}`);
      const { result: r1, notice: n1 } = await this.runOnce(tool1, uid, prompt, abort.signal, media);

      if (abort.signal.aborted || r1.error) {
        if (!abort.signal.aborted) {
          await this.ilink.sendText(uid, formatResponse(n1 + r1.text, { tool: adapter1.displayName, error: true }), {
            priority: 'final', generation: taskGeneration,
          });
        }
        return;
      }

      if (r1.sessionId && adapter1.capabilities.sessionResume) {
        this.sessions.setSession(uid, tool1, r1.sessionId);
      }

      // Step 2: run tool2 with tool1's output as context
      log.debug(`[chain] step2: ${tool2}`);
      const chainPrompt = `以下是 ${adapter1.displayName} 对「${prompt}」的分析结果:\n\n${r1.text}\n\n---\n\n请基于以上内容继续工作。`;

      const { result: r2, notice: n2 } = await this.runOnce(tool2, uid, chainPrompt, abort.signal);

      if (abort.signal.aborted) return;

      if (r2.sessionId && adapter2.capabilities.sessionResume) {
        this.sessions.setSession(uid, tool2, r2.sessionId);
      }

      this.sessions.update(uid, { defaultTool: tool2 });
      this.lastResponse.set(uid, { tool: adapter2.displayName, text: r2.text });

      const elapsed = Date.now() - start;
      await this.ilink.sendText(uid, formatResponse(n2 + r2.text, {
        tool: `${adapter1.displayName} → ${adapter2.displayName}`,
        duration: elapsed,
        error: r2.error,
      }), { priority: 'final', generation: taskGeneration });
    } catch (err: unknown) {
      if (!abort.signal.aborted) {
        log.error(`[chain] 失败:`, err);
        if (!isDeliveryFinalizationError(err)) {
          await this.ilink.sendText(uid, `链式调用失败: ${(err as Error).message}`, {
            priority: 'final', generation: taskGeneration,
          });
        }
      }
    } finally {
      stopTyping();
      this.active.delete(`${uid}:${tool1}`);
      this.active.delete(`${uid}:${tool2}`);
    }
  }

  // ─── Execute once, clean up stale session on failure ─
  // Executes the prompt exactly once. On failure, if a session was active,
  // clears it so the next request gets a fresh session — but does NOT
  // re-execute, because the prompt may have had side-effects.

  private async runOnce(
    toolName: string,
    uid: string,
    prompt: string,
    signal: AbortSignal,
    media?: DownloadedMedia[],
    onIntermediate?: (msg: import('../adapters/base.js').IntermediateMessage) => void,
  ): Promise<{ result: import('../adapters/base.js').ExecResult; notice: string }> {
    const adapter = this.registry.get(toolName)!;
    const extraArgs = this.config.tools[toolName]?.args;
    const initialSettings = this.sessions.get(uid);
    const normalizedModel = this.normalizeModelArg(initialSettings.model || '');
    if (normalizedModel !== initialSettings.model) {
      this.sessions.update(uid, { model: normalizedModel });
    }
    const settings = this.sessions.get(uid);
    const hadSession = adapter.capabilities.sessionResume && !!settings.sessionIds[toolName];

    if (signal.aborted) return { result: { text: '已取消', error: true }, notice: '' };

    // 追加 SEND_FILE 提示到 prompt
    const sendFileHint = '\n\n[提示: 如果需要发送文件/图片到微信，在响应中包含标记 [SEND_FILE: 文件路径]]';
    const enhancedPrompt = prompt + sendFileHint;

    const result = await adapter.execute(enhancedPrompt, {
      settings, workDir: this.config.workDir, timeout: this.config.cliTimeout, extraArgs, signal,
      askUser: (req) => this.askUserViaWeChat(uid, toolName, req),
      media,
      onIntermediate,
    });

    if (result.sessionExpired && hadSession && !signal.aborted) {
      log.warn(`[${toolName}] 会话已过期，已清除旧会话`);
      this.sessions.clearSession(uid, toolName);
      return { result, notice: '[会话已过期并自动清除，如需重试请重新发送]\n\n' };
    }
    return { result, notice: '' };
  }

  // ─── Execute single tool ──────────────────────────────

  // ─── AskUserQuestion via WeChat ─────────────────────────

  private async askUserViaWeChat(uid: string, toolName: string, req: AskUserRequest): Promise<Record<string, string>> {
    const adapter = this.registry.get(toolName);
    const displayName = adapter?.displayName ?? toolName;

    // Format questions for WeChat display
    const lines: string[] = [`${displayName} 需要你的回答:`];
    for (const q of req.questions) {
      lines.push('');
      lines.push(`❓ ${q.question}`);
      q.options.forEach((opt, i) => {
        lines.push(`  ${i + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`);
      });
      if (q.multiSelect) lines.push('  (可多选，用逗号分隔数字)');
    }
    lines.push(`— ${displayName} | 等待回复`);

    await this.ilink.sendText(uid, lines.join('\n'));

    // Wait for user reply (timeout 5 min); key: "${uid}:${toolName}" for concurrent support
    const pendingKey = `${uid}:${toolName}`;
    const reply = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingQuestions.delete(pendingKey);
        reject(new Error('回复超时'));
      }, 300_000);
      this.pendingQuestions.set(pendingKey, { resolve, timeout, toolName });
    });

    // Parse reply → map to question answers
    const answers: Record<string, string> = {};
    const replyParts = reply.split(/[,，]/);

    for (let i = 0; i < req.questions.length; i++) {
      const q = req.questions[i];
      const userInput = (replyParts[i] || reply).trim();

      // Try to match by number
      const num = parseInt(userInput);
      if (num >= 1 && num <= q.options.length) {
        answers[q.question] = q.options[num - 1].label;
      } else {
        // Try to match by label
        const match = q.options.find(o => o.label.toLowerCase() === userInput.toLowerCase());
        answers[q.question] = match ? match.label : userInput;
      }
    }

    log.debug(`[askUser] answers: ${JSON.stringify(answers)}`);
    return answers;
  }

  private async exec(
    uid: string,
    toolName: string,
    prompt: string,
    media?: DownloadedMedia[],
    taskGeneration?: number,
  ): Promise<void> {
    const adapter = this.registry.get(toolName);
    if (!adapter) return;

    const abort = new AbortController();
    this.active.set(`${uid}:${toolName}`, { abort, tool: toolName });
    const stopTyping = await this.ilink.startTyping(uid);
    const start = Date.now();
    const settings = this.sessions.get(uid);
    const msgMode = this.normalizeMsgMode(settings.msgMode);
    taskGeneration ??= (this.ilink as ILinkClient & {
      getDeliveryStatus?: (userId: string) => { quota: { generation: number } };
    }).getDeliveryStatus?.call(this.ilink, uid)?.quota.generation;

    // Track if we've streamed text (to avoid duplicate with final result)
    let hasStreamedText = false;
    let intermediateSendFailed = false;

    // Serialize intermediate sends in-order to avoid burst/concurrency.
    let sendQueue: Promise<unknown> = Promise.resolve();
    const enqueueIntermediateSend = (text: string, priority: 'intermediate' | 'activity' = 'intermediate'): void => {
      if (!text.trim()) return;
      sendQueue = sendQueue
        .then(() => this.ilink.sendText(uid, text, {
          streamType: 'intermediate',
          priority,
          generation: taskGeneration,
        }))
        .catch((err) => {
          intermediateSendFailed = true;
          log.error(`[${toolName}] 发送中间消息失败:`, err);
        });
    };

    // Keep text/thinking and tool activity as two independent streams.
    // This allows tool blocks to be sent as standalone messages while preserving order.
    const textLines: string[] = [];
    // Per-request: carries a marker head that straddles two streamed blocks.
    const stripSendFileMarkers = createSendFileMarkerStripper();
    const activityLines: string[] = [];
    const finalActivityLines: string[] = [];
    /** Raw tool payloads for the summarizer; `finalActivityLines` is already condensed
     *  to one display line per call and cannot be summarized back into a flow. */
    const activityRecords: ActivityRecord[] = [];
    let textFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let activityFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const clearActivityFlushTimer = (): void => {
      if (activityFlushTimer !== null) clearTimeout(activityFlushTimer);
      activityFlushTimer = null;
    };
    const discardActivityBatch = (): void => {
      clearActivityFlushTimer();
      activityLines.length = 0;
    };
    abort.signal.addEventListener('abort', discardActivityBatch, { once: true });

    const flushTextBatch = (): void => {
      if (textFlushTimer) {
        clearTimeout(textFlushTimer);
        textFlushTimer = null;
      }
      if (textLines.length === 0) return;
      const payload = textLines.join('\n\n');
      textLines.length = 0;
      enqueueIntermediateSend(payload);
    };

    const flushActivityBatch = (): void => {
      clearActivityFlushTimer();
      if (msgMode !== 'verbose' || abort.signal.aborted) {
        activityLines.length = 0;
        return;
      }
      if (activityLines.length === 0) return;
      const payload = ['Activity', ...activityLines].join('\n');
      activityLines.length = 0;
      enqueueIntermediateSend(payload, 'activity');
    };

    const scheduleActivityFlush = (): void => {
      // Bound the batch age from its first event, even under continuous tool activity.
      if (activityFlushTimer !== null) return;
      activityFlushTimer = setTimeout(flushActivityBatch, 5000);
    };

    const scheduleTextFlush = (): void => {
      if (textFlushTimer) clearTimeout(textFlushTimer);
      textFlushTimer = setTimeout(() => {
        textFlushTimer = null;
        flushTextBatch();
      }, 2500);
    };

    // Streaming intermediate messages (for verbose/normal mode)
    const onIntermediate = msgMode !== 'compact' ? (msg: import('../adapters/base.js').IntermediateMessage) => {
      if (abort.signal.aborted) return;
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      switch (msg.type) {
        case 'tool_use':
          if (msgMode === 'normal') {
            finalActivityLines.push(content || `- ${msg.toolName || 'Tool'}`);
            activityRecords.push({
              toolCallId: msg.toolCallId,
              toolName: msg.toolName,
              use: msg.raw || content || '',
            });
          } else if (msgMode === 'verbose') {
            // Boundary: flush pending text first, then append activity.
            flushTextBatch();
            if (content) {
              activityLines.push(content);
            } else {
              activityLines.push(`- ${msg.toolName || 'Tool'}`);
            }
            scheduleActivityFlush();
          }
          break;
        case 'thinking':
          // thinking 显示只由 showThoughts 控制，与 msgMode 无关
          if (settings.showThoughts && content) {
            // Boundary: flush pending activity first, then append text.
            flushActivityBatch();
            textLines.push(`💭 ${content}`);
            scheduleTextFlush();
          }
          break;
        case 'text': {
          // Markers must not reach WeChat: the final text gets them stripped by
          // parseAndSendFiles, but streamed chunks never pass through it.
          const visible = content ? stripSendFileMarkers(content) : '';
          if (visible) {
            hasStreamedText = true;
            // Boundary: flush pending activity first, then append text.
            flushActivityBatch();
            textLines.push(visible);
            scheduleTextFlush();
          }
          break;
        }
        case 'tool_result':
          // normal mode keeps results off-screen, but the summarizer needs them.
          if (msgMode === 'normal') attachActivityResult(activityRecords, msg);
          if (msgMode === 'verbose' && content) {
            flushTextBatch();
            activityLines.push(content);
            scheduleActivityFlush();
          }
          break;
      }
    } : undefined;

    try {
      const { result, notice } = await this.runOnce(toolName, uid, prompt, abort.signal, media, onIntermediate);

      // Ensure all buffered intermediate content is emitted before final response.
      flushTextBatch();
      flushActivityBatch();
      await sendQueue;

      if (abort.signal.aborted) return;

      if (result.sessionId && adapter.capabilities.sessionResume) {
        this.sessions.setSession(uid, toolName, result.sessionId);
      }

      // Parse [SEND_FILE: path] markers and send files
      const { text: cleanText, sentFiles, failedFiles } = await this.parseAndSendFiles(uid, result.text);

      // Store for >> relay; auto-switch defaultTool to last used tool
      this.lastResponse.set(uid, { tool: adapter.displayName, text: cleanText });
      this.sessions.update(uid, { defaultTool: toolName });

      // Send thinking content if enabled (only in compact mode, non-compact already streamed)
      if (settings.showThoughts && result.thinking && msgMode === 'compact') {
        await this.sendTextAfterConfirmation(uid, `💭 思考:\n${result.thinking}\n\n---`, {
          priority: 'intermediate',
          generation: taskGeneration,
        }, `${toolName}:thinking`);
      }

      const sentNotice = [
        sentFiles.length > 0 ? `\n[已发送文件: ${sentFiles.join(', ')}]` : '',
        failedFiles.length > 0 ? `\n[⚠️ 文件发送失败: ${failedFiles.join('; ')}]` : '',
      ].join('');

      // Over one page → ask the summarizer for a single condensed page instead of
      // splitting into Activity (1/n), (2/n)… Any failure falls back to the split.
      let summaryPageSent = false;
      let summarizerDegraded = false;
      if (msgMode === 'normal' && finalActivityLines.length > 0 && !this.fitsOneActivityPage(finalActivityLines)) {
        const creds = resolveSummarizerCredentials(this.config.summarizer);
        if (creds) {
          await this.sendTextAfterConfirmation(uid, ACTIVITY_SUMMARY_PENDING_NOTICE, {
            priority: 'activity',
            generation: taskGeneration,
          }, `${toolName}:activity-pending`);
          const page = await summarizeActivity(activityRecords, creds, prompt, this.config.summarizer?.style);
          if (page) {
            await this.sendTextAfterConfirmation(uid, `Activity（摘要）\n${page}`, {
              priority: 'activity',
              generation: taskGeneration,
            }, `${toolName}:activity-summary`);
            summaryPageSent = true;
          } else {
            summarizerDegraded = true;
          }
        }
      }

      // One notice per session: a long run can overflow on every turn, and repeating the
      // same line would be noisier than the batching it is describing.
      const summarizerNotice = summarizerDegraded && !this.summarizerNoticeSent.has(uid)
        ? `\n${ACTIVITY_SUMMARY_DEGRADED_NOTICE}`
        : '';
      if (summarizerDegraded) this.summarizerNoticeSent.add(uid);

      const splitActivitySent = !summaryPageSent && msgMode === 'normal' && finalActivityLines.length > 0
        ? await this.sendNormalActivityBatches(uid, finalActivityLines, taskGeneration)
        : false;

      const finalActivityBlock = msgMode === 'normal' && finalActivityLines.length > 0 && !splitActivitySent && !summaryPageSent
        ? `Activity\n${finalActivityLines.join('\n')}\n\n`
        : '';

      // If text was already streamed, only send footer (avoid duplicate large-body resend).
      if (hasStreamedText) {
        const tailNotice = intermediateSendFailed
          ? `${notice}[部分中间消息发送失败]${sentNotice}${summarizerNotice}`
          : `${notice}${sentNotice}${summarizerNotice}`;
        await this.sendTextAfterConfirmation(uid, formatResponse(`${finalActivityBlock}${tailNotice}`.trim(), {
          tool: adapter.displayName,
          duration: result.duration || (Date.now() - start),
          error: result.error,
          usage: result.usage,
        }), { priority: 'final', generation: taskGeneration }, `${toolName}:final`);
      } else {
        // compact mode or no streamed text: send full result
        await this.sendTextAfterConfirmation(uid, formatResponse(`${finalActivityBlock}${notice}${cleanText}${sentNotice}${summarizerNotice}`, {
          tool: adapter.displayName,
          duration: result.duration || (Date.now() - start),
          error: result.error,
          usage: result.usage,
        }), { priority: 'final', generation: taskGeneration }, `${toolName}:final`);
      }
    } catch (err: unknown) {
      discardActivityBatch();
      if (!abort.signal.aborted) {
        log.error(`[${toolName}] 失败:`, err);
        await this.sendTextAfterConfirmation(uid, `失败: ${(err as Error).message}`, {
          priority: 'final',
          generation: taskGeneration,
        }, `${toolName}:failure`);
      }
    } finally {
      // Defensive cleanup for pending timers when task exits early.
      if (textFlushTimer) clearTimeout(textFlushTimer);
      discardActivityBatch();
      abort.signal.removeEventListener('abort', discardActivityBatch);
      stopTyping();
      this.active.delete(`${uid}:${toolName}`);
    }
  }

  private async parseAndSendFiles(
    uid: string,
    text: string,
  ): Promise<{ text: string; sentFiles: string[]; failedFiles: string[] }> {
    const { existsSync } = await import('node:fs');
    const sentFiles: string[] = [];
    // Failures used to be log-only, so a file that never sent looked identical to a
    // successful one from inside WeChat. Collect them and report back to the user.
    const failedFiles: string[] = [];
    const regex = sendFileMarkerRegex();
    let match;
    const workDir = this.sessions.get(uid).workDir || this.config.workDir;

    while ((match = regex.exec(text)) !== null) {
      let filePath = match[1].trim();
      
      // 处理相对路径
      if (!filePath.match(/^[A-Za-z]:/) && !filePath.startsWith('/')) {
        filePath = join(workDir, filePath);
      }

      const baseName = filePath.split(/[\\/]/).pop() || filePath;

      try {
        if (!existsSync(filePath)) {
          log.warn(`[SEND_FILE] 文件不存在: ${filePath}`);
          failedFiles.push(`${baseName}（文件不存在）`);
          continue;
        }

        const ext = filePath.split('.').pop()?.toLowerCase();
        if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext || '')) {
          await this.ilink.sendImage(uid, filePath);
        } else if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext || '')) {
          await this.ilink.sendVideo(uid, filePath);
        } else {
          await this.ilink.sendFile(uid, filePath);
        }
        sentFiles.push(baseName);
        log.info(`[SEND_FILE] 已发送: ${filePath}`);
      } catch (err) {
        log.error(`[SEND_FILE] 发送失败: ${filePath}`, err);
        failedFiles.push(`${baseName}（${(err as Error).message || '未知错误'}）`);
      }
    }

    // 移除标记
    const cleanText = text.replace(sendFileMarkerRegex(), '').trim();
    return { text: cleanText, sentFiles, failedFiles };
  }
}
