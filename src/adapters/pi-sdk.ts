import { log } from '../utils/logger.js';
import { DEFAULT_CLI_TIMEOUT } from '../config.js';
import type {
  AdapterContextStats,
  CLIAdapter,
  AdapterCapabilities,
  ExecOptions,
  ExecResult,
  ExecResultUsage,
  IntermediateMessage,
  TextHistoryItem,
  TextHistoryPage,
  TextHistoryQuery,
} from './base.js';
import { asString, buildMediaPrompt, captureRawPayload, pickStringField, summarizeToolResult, summarizeToolUse } from './base.js';

// ─── Structural SDK types (no SDK import — keeps this module unit-testable) ──
// The pi package is an optional dependency and MUST NOT be statically imported
// at module top level: on machines without it, a static import would crash the
// whole bridge at startup. All SDK access goes through the dynamic import in
// defaultSdkLoader / the injected loader below.

export interface PiEventLike {
  type: string;
  [k: string]: unknown;
}

export interface PiMessageLike {
  role?: string;
  content?: Array<{ type?: string; text?: string; thinking?: string }> | unknown;
  /** Unix milliseconds; used by /history for the per-item header. */
  timestamp?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  errorMessage?: string;
}

/** One persisted session entry (JSONL line minus the header). Only the fields
 *  /history reads are declared. */
export interface PiSessionEntryLike {
  type?: string;
  id?: string;
  timestamp?: string;
  message?: PiMessageLike;
}

/** The slice of SessionManager used to read history offline. */
export interface PiSessionManagerLike {
  /** Linear root→leaf branch; abandoned /fork branches are excluded. */
  getBranch(fromId?: string): PiSessionEntryLike[];
}

/** Session-level cumulative stats as reported by AgentSession.getSessionStats(). */
export interface PiSessionStatsLike {
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  toolResults?: number;
  totalMessages?: number;
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  cost?: number;
  contextUsage?: PiContextUsageLike | undefined;
  [k: string]: unknown;
}

/** Context-window occupancy as reported by AgentSession.getContextUsage().
 *  tokens/percent may be null when the size is unknown (e.g. right after a
 *  compaction with no subsequent model response). */
export interface PiContextUsageLike {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** The subset of AgentSession this adapter consumes (fakes implement just this). */
export interface PiSessionLike {
  readonly sessionId: string;
  subscribe(listener: (ev: PiEventLike) => void): () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void> | void;
  dispose(): void;
  readonly agent: { readonly state: { readonly messages: readonly PiMessageLike[] } };
  /** Whole-session cumulative billed usage (pi counts every billed call, incl.
   *  compaction summaries). Used by the diff method for per-run usage. */
  getSessionStats(): PiSessionStatsLike;
  /** Context-window occupancy as of the last model response, if known. */
  getContextUsage(): PiContextUsageLike | undefined;
  /** Binds extensions and emits session_start (pi ≥1.0; absent on older SDKs). */
  bindExtensions?(bindings: Record<string, unknown>): Promise<void>;
}

export interface PiSessionOptions {
  workDir: string;
  /** Session id (UUID) previously returned by pi, to resume; falsy = new session. */
  sessionId?: string;
  /** Raw model name from settings (bare id or `provider/id`); falsy = SDK default. */
  model?: string;
  /** pi thinking level ('off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max'). */
  thinkingLevel?: string;
  /** Allowlist of tool names. */
  tools?: string[];
  /** Tool names to exclude after any allowlist (e.g. interactive question tools). */
  excludeTools?: string[];
}

export type PiSessionFactory = (opts: PiSessionOptions) => Promise<PiSessionLike>;

export interface PiModelLike {
  id: string;
  provider: string;
}

export interface PiModelRuntimeLike {
  getModel(providerId: string, modelId: string): unknown;
  getAvailable(): Promise<readonly PiModelLike[]>;
  /** Reloads models.json and provider config; older SDK builds may omit it. */
  refresh?(options?: { allowNetwork?: boolean; force?: boolean; signal?: AbortSignal }): Promise<unknown>;
}

/** Resource loader subset needed to add SDK-side built-in extensions. */
export interface PiResourceLoaderLike {
  reload(): Promise<void>;
}

export interface PiSettingsManagerLike {
  applyOverrides(overrides: Record<string, unknown>): void;
}

export interface PiSdkModule {
  createAgentSession(options: Record<string, unknown>): Promise<{ session: unknown }>;
  SessionManager: {
    create(cwd: string, ...args: unknown[]): unknown;
    open(path: string, ...args: unknown[]): unknown;
    list(cwd: string, ...args: unknown[]): Promise<Array<{ id: string; path: string }>>;
  };
  ModelRuntime: {
    create(...args: unknown[]): Promise<PiModelRuntimeLike>;
  };
  DefaultResourceLoader?: new (options: {
    cwd: string;
    agentDir: string;
    extensionFactories?: unknown[];
  }) => PiResourceLoaderLike;
  getAgentDir?: () => string;
  SettingsManager?: { create(cwd: string, agentDir?: string): PiSettingsManagerLike };
  createCodemodeExtension?: (options?: Record<string, unknown>) => unknown;
}

export type PiSdkLoader = () => Promise<PiSdkModule>;

/** Default loader: dynamic import so machines without the pi package stay healthy. */
const defaultSdkLoader: PiSdkLoader = async () =>
  (await import('@earendil-works/pi-coding-agent')) as unknown as PiSdkModule;

const PI_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Cap for /models update: pi fetches the provider catalogs and caches them itself. */
const MODEL_SYNC_TIMEOUT_MS = 15_000;

// ─── Pure event mapping (fixture-testable, no SDK dependency) ────────────────

/** Extract the concatenated text blocks out of a tool_execution_end result
 *  (`result.content: [{type:'text', text}]`). */
function extractToolResultText(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}

/** pi puts the call id on tool events under one of several spellings depending on SDK
 *  version; a missing id is fine — the result is then paired by arrival order. The field
 *  is omitted rather than set to '' so an absent id stays visibly absent. */
function toolCallIdOf(ev: PiEventLike): string {
  return pickStringField(ev as Record<string, unknown>, ['toolCallId', 'tool_call_id', 'callId', 'id']);
}

function callIdField(ev: PiEventLike): { toolCallId?: string } {
  const id = toolCallIdOf(ev);
  return id ? { toolCallId: id } : {};
}

/** Error results may not carry the standard `content: [{type:'text'}]` shape
 *  (the SDK error path differs), so fall back to stringifying the raw result —
 *  otherwise "  ↳ Error: " would trail off with nothing after it. */
function extractToolErrorText(result: unknown): string {
  return extractToolResultText(result) || asString(result).trim();
}

/** Map one pi SDK event to 0..n intermediate messages. Pure: no SDK import,
 *  no side effects. Delta-class events (message_update etc.) yield nothing —
 *  WeChat only renders block-level output. */
export function mapPiEvent(ev: PiEventLike): IntermediateMessage[] {
  const messages: IntermediateMessage[] = [];

  if (ev.type === 'tool_execution_start') {
    const toolName = typeof ev.toolName === 'string' && ev.toolName ? ev.toolName : 'Tool';
    messages.push({
      type: 'tool_use',
      content: summarizeToolUse(toolName, ev.args),
      toolName,
      ...callIdField(ev),
      raw: captureRawPayload(ev.args),
    });
    return messages;
  }

  if (ev.type === 'tool_execution_end') {
    const toolName = typeof ev.toolName === 'string' && ev.toolName ? ev.toolName : 'Tool';
    const resultText = ev.isError ? extractToolErrorText(ev.result) : extractToolResultText(ev.result);
    if (ev.isError) {
      const text = extractToolErrorText(ev.result);
      messages.push({
        type: 'tool_result',
        content: `  ↳ Error: ${text.substring(0, 100)}`,
        toolName,
        ...callIdField(ev),
        raw: captureRawPayload(text),
      });
    } else {
      const summary = summarizeToolResult(toolName, extractToolResultText(ev.result));
      if (summary) {
        messages.push({
          type: 'tool_result',
          content: summary,
          toolName,
          ...callIdField(ev),
          raw: captureRawPayload(resultText),
        });
      }
    }
    return messages;
  }

  if (ev.type === 'message_end') {
    const message = ev.message as { role?: unknown; content?: unknown } | undefined;
    // Skip user-message echoes; only assistant output is forwarded.
    if (!message || message.role !== 'assistant') return messages;
    const content = message.content;
    if (!Array.isArray(content)) return messages;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; text?: unknown; thinking?: unknown };
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        messages.push({ type: 'text', content: b.text });
      } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        messages.push({ type: 'thinking', content: b.thinking });
      }
      // toolCall blocks are skipped on purpose: tool info already arrives via
      // tool_execution_start/end, emitting it here would duplicate every call.
    }
  }

  return messages;
}

/** Flatten a session branch into assistant reply bodies. One assistant message
 *  is one item; its text blocks are joined with a blank line. thinking and
 *  tool calls are deliberately dropped: /history is about what the model said. */
export function extractAssistantTexts(entries: readonly PiSessionEntryLike[]): TextHistoryItem[] {
  const items: TextHistoryItem[] = [];
  for (const entry of entries) {
    if (!entry || entry.type !== 'message') continue;
    const message = entry.message;
    if (!message || message.role !== 'assistant') continue;

    let text = '';
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: unknown; text?: unknown };
        if (b.type !== 'text' || typeof b.text !== 'string') continue;
        const t = b.text.trim();
        if (!t) continue;
        text = text ? `${text}\n\n${t}` : t;
      }
    }

    const errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage.trim() : '';
    if (errorMessage) text = text ? `${text}\n\n[错误] ${errorMessage}` : `[错误] ${errorMessage}`;
    if (!text) continue;

    const parsed = typeof message.timestamp === 'number'
      ? message.timestamp
      : Date.parse(String(entry.timestamp ?? ''));
    items.push({
      id: typeof entry.id === 'string' ? entry.id : '',
      time: Number.isFinite(parsed) ? parsed : 0,
      text,
    });
  }
  return items;
}

/** Take one page back from `beforeId`. The cursor is an entry id rather than an
 *  offset so replies arriving between pages cannot shift the window. */
export function pageTextHistory(
  items: readonly TextHistoryItem[],
  limit: number,
  beforeId?: string,
): TextHistoryPage {
  const cursor = beforeId ? items.findIndex((item) => item.id === beforeId) : -1;
  // Unknown cursor (session rewritten, /fork, compaction) falls back to the
  // newest page instead of returning nothing.
  const end = cursor >= 0 ? cursor : items.length;
  const start = Math.max(0, end - Math.max(1, limit));
  return { items: items.slice(start, end), hasMore: start > 0 };
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export interface PiAdapterDeps {
  /** Injected for tests; defaults to dynamic import of the pi package. */
  sdkLoader?: PiSdkLoader;
  /** Injected for tests; defaults to the real createAgentSession flow. */
  sessionFactory?: PiSessionFactory;
}

export class PiAdapter implements CLIAdapter {
  readonly name = 'pi';
  readonly displayName = 'Pi';
  readonly command = 'pi';
  readonly capabilities: AdapterCapabilities = {
    streaming: true, jsonOutput: true, sessionResume: true,
    modes: ['full', 'auto', 'safe'], hasEffort: true, hasModel: true, hasSearch: false, hasBudget: false,
  };

  private readonly sdkLoader: PiSdkLoader;
  private readonly sessionFactory: PiSessionFactory;
  private modelRuntimePromise: Promise<PiModelRuntimeLike> | null = null;
  /** Latest live session, disposed by close() on shutdown. */
  private session: PiSessionLike | null = null;

  constructor(deps?: PiAdapterDeps) {
    this.sdkLoader = deps?.sdkLoader ?? defaultSdkLoader;
    this.sessionFactory = deps?.sessionFactory ?? ((opts) => this.createDefaultSession(opts));
  }

  async isAvailable(): Promise<boolean> {
    try {
      const runtime = await this.getModelRuntime();
      const available = await runtime.getAvailable();
      return available.length > 0;
    } catch {
      log.info('[pi] 未安装 pi');
      return false;
    }
  }

  async listModels(): Promise<string[]> {
    const runtime = await this.getModelRuntime();
    // The runtime is created once and memoized, so a models.json edit would otherwise stay
    // invisible until restart. refresh() rereads it; the network catalog refresh stays off,
    // matching the create() path.
    await runtime.refresh?.({ allowNetwork: false });
    const available = await runtime.getAvailable();
    return available.map((m) => `${m.provider}/${m.id}`);
  }

  /** Pull the provider model catalog from the network; the result is cached by pi itself. */
  async syncModels(): Promise<string[]> {
    const runtime = await this.getModelRuntime();
    if (!runtime.refresh) throw new Error('pi SDK 不支持目录同步');
    try {
      await runtime.refresh({
        allowNetwork: true,
        // Manual refresh: bypass pi's 4h catalog freshness window.
        force: true,
        signal: AbortSignal.timeout(MODEL_SYNC_TIMEOUT_MS),
      });
    } catch (err) {
      if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') {
        throw new Error(`目录同步超时（${MODEL_SYNC_TIMEOUT_MS / 1000} 秒）`);
      }
      throw err;
    }
    const available = await runtime.getAvailable();
    return available.map((m) => `${m.provider}/${m.id}`);
  }

  close(): void {
    try { this.session?.dispose(); } catch { /* ignore */ }
    this.session = null;
  }

  async execute(prompt: string, opts: ExecOptions): Promise<ExecResult> {
    const { settings, signal, onIntermediate } = opts;
    const workDir = settings.workDir || opts.workDir;
    const start = Date.now();
    const timeout = opts.timeout || DEFAULT_CLI_TIMEOUT;

    if (signal?.aborted) return { text: '已取消', error: true };

    let fullPrompt = buildMediaPrompt(prompt, opts.media, workDir);
    if (settings.systemPrompt) {
      // Prefix form (not systemPromptOverride): keeps pi's default coding prompt.
      fullPrompt = `[system instructions]\n${settings.systemPrompt}\n\n${fullPrompt}`;
    }

    // mode: auto → default toolset; safe/plan → read-only tools (plan is not
    // declared in capabilities.modes, router treats it as safe). full → no
    // allowlist and no exclusions at all: the toolset comes entirely from pi's
    // own settings (defaultTools + all extension/SDK custom tools).
    const fullMode = settings.mode === 'full';
    const tools = fullMode ? undefined
      : settings.mode === 'auto'
        ? ['read', 'bash', 'edit', 'write']
        : ['read', 'grep', 'find', 'ls'];
    // ask_question needs interactive replies the bridge cannot answer in phase
    // 1, so it is excluded on the controlled modes; full leaves it to pi.
    const excludeTools = fullMode ? undefined : ['ask_question'];
    const thinkingLevel = settings.effort && PI_THINKING_LEVELS.has(settings.effort)
      ? settings.effort
      : undefined;

    let session: PiSessionLike;
    try {
      session = await this.sessionFactory({
        workDir: workDir || process.cwd(),
        sessionId: settings.sessionIds[this.name],
        model: settings.model || undefined,
        thinkingLevel,
        tools,
        excludeTools,
      });
    } catch (err) {
      return {
        text: `pi 会话创建失败: ${(err as Error).message}`,
        error: true,
        duration: Date.now() - start,
      };
    }
    // Replace the cached session, disposing the previous one so repeated
    // execute() calls (e.g. session resume miss → new session) never leak it.
    if (this.session && this.session !== session) {
      try { this.session.dispose(); } catch { /* already gone */ }
    }
    this.session = session;

    // Snapshot the session-wide totals BEFORE this run's prompt. Per-run usage
    // is then the diff to the totals after the run — this covers every billed
    // call this run actually made (incl. any compaction summaries) exactly once,
    // unlike summing per-message usage which re-counts shared history per call.
    const beforeStats = PiAdapter.readStats(session);

    // Idle-timeout anti-wedge (mirrors claude.ts): the timer is re-armed on every
    // event, so a long-but-healthy run is never cut off, while a run that stops
    // producing output is aborted after `timeout` of silence.
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const armIdleTimeout = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        void Promise.resolve(session.abort()).catch(() => { /* ignore */ });
      }, timeout);
    };

    const onAbort = () => {
      void Promise.resolve(session.abort()).catch(() => { /* ignore */ });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // Subscribe before prompt so no block-level event is missed. Unsubscribe
      // in finally so events arriving after prompt resolves cannot re-arm the
      // idle timer or inject intermediate messages into the next run.
      const unsubscribe = session.subscribe((ev) => {
        armIdleTimeout();
        if (signal?.aborted) return;
        for (const msg of mapPiEvent(ev)) onIntermediate?.(msg);
      });
      try {
        armIdleTimeout();

        log.debug(`[pi] prompt (model=${settings.model || 'default'} thinking=${thinkingLevel || 'default'} mode=${settings.mode} timeout=${timeout}ms)`);
        await session.prompt(fullPrompt);
      } finally {
        unsubscribe();
      }
    } catch (err) {
      if (signal?.aborted) return { text: '已取消', error: true, duration: Date.now() - start };
      if (timedOut) return this.timeoutResult(timeout, start);
      return {
        text: `pi 执行失败: ${(err as Error).message}`,
        error: true,
        duration: Date.now() - start,
      };
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (signal?.aborted) return { text: '已取消', error: true, duration: Date.now() - start };
    if (timedOut) return this.timeoutResult(timeout, start);

    return this.assembleResult(session, start, beforeStats);
  }

  private timeoutResult(timeout: number, start: number): ExecResult {
    const mins = Math.round(timeout / 60000);
    log.warn(`[pi] 空闲超时 (${timeout}ms 无消息)，已中止`);
    return {
      text: `执行超时（${mins} 分钟无响应），已自动中止。`,
      error: true,
      duration: Date.now() - start,
    };
  }

  /** Build the ExecResult from the final agent state: last assistant message
   *  for text/thinking/error; usage diffed against the pre-run session totals,
   *  so it reflects THIS run's billed calls only (M8). */
  private assembleResult(
    session: PiSessionLike,
    start: number,
    beforeStats: PiSessionStatsLike | undefined,
  ): ExecResult {
    const messages = Array.isArray(session.agent.state.messages) ? session.agent.state.messages : [];
    const assistantMessages = messages.filter((m) => m && m.role === 'assistant');
    const last = assistantMessages[assistantMessages.length - 1];

    let text = '';
    let thinking = '';
    let error = false;
    if (last) {
      if (typeof last.errorMessage === 'string' && last.errorMessage) {
        text = last.errorMessage;
        error = true;
      } else if (Array.isArray(last.content)) {
        for (const block of last.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') text += block.text;
          else if (block.type === 'thinking' && typeof block.thinking === 'string') thinking += block.thinking;
        }
      }
    }

    const afterStats = PiAdapter.readStats(session);
    const usage = beforeStats && afterStats
      ? PiAdapter.diffUsage(beforeStats, afterStats)
      : undefined;

    return {
      text: text || '(无输出)',
      thinking: thinking || undefined,
      sessionId: session.sessionId,
      duration: Date.now() - start,
      error,
      usage,
    };
  }

  /** Session-level runtime stats for the /context command. null = no live
   *  session yet (nothing has run since bridge start). */
  getContext(): AdapterContextStats | null {
    const session = this.session;
    if (!session) return null;
    const stats = PiAdapter.readStats(session);
    if (!stats) return { sessionId: session.sessionId };
    const t = stats.tokens ?? {};
    return {
      sessionId: session.sessionId,
      window: stats.contextUsage
        ? {
            tokens: stats.contextUsage.tokens ?? null,
            contextWindow: stats.contextUsage.contextWindow,
            percent: stats.contextUsage.percent ?? null,
          }
        : undefined,
      totals: {
        input: t.input ?? 0,
        output: t.output ?? 0,
        cacheRead: t.cacheRead ?? 0,
        cacheWrite: t.cacheWrite ?? 0,
        cost: stats.cost ?? 0,
      },
      messages: {
        user: stats.userMessages ?? 0,
        assistant: stats.assistantMessages ?? 0,
        toolCalls: stats.toolCalls ?? 0,
        toolResults: stats.toolResults ?? 0,
      },
    };
  }

  /** One page of assistant reply bodies for /history, read from the persisted
   *  session file. Reads the branch, not the raw JSONL, so /fork branches and
   *  compaction bookkeeping stay out of the result. */
  async getTextHistory(query: TextHistoryQuery): Promise<TextHistoryPage> {
    const { sessionId, workDir, limit, beforeId } = query;
    if (!sessionId) throw new Error('还没有 pi 会话记录');

    const pi = await this.sdkLoader();
    let path: string | undefined;
    try {
      const sessions = await pi.SessionManager.list(workDir);
      path = sessions.find((s) => s.id === sessionId)?.path;
    } catch (err) {
      throw new Error(`读取会话列表失败: ${(err as Error).message}`);
    }
    if (!path) throw new Error('会话文件不存在（可能已被清理，或工作目录已变）');

    let entries: PiSessionEntryLike[];
    try {
      const manager = pi.SessionManager.open(path) as unknown as PiSessionManagerLike;
      entries = manager.getBranch();
    } catch (err) {
      throw new Error(`读取会话内容失败: ${(err as Error).message}`);
    }

    return pageTextHistory(extractAssistantTexts(entries), limit, beforeId);
  }

  /** Read session-wide totals defensively (never crash the run on a session
   *  shape we did not expect). */
  private static readStats(session: PiSessionLike): PiSessionStatsLike | undefined {
    try {
      return session.getSessionStats?.();
    } catch {
      return undefined;
    }
  }

  /** Per-run usage = session totals after − before. Every billed call of this
   *  run is counted once; history from earlier turns cancels out in the diff. */
  private static diffUsage(
    before: PiSessionStatsLike,
    after: PiSessionStatsLike,
  ): ExecResultUsage | undefined {
    const sub = (a: number | undefined, b: number | undefined): number =>
      Math.max(0, (a ?? 0) - (b ?? 0));
    const bt = before.tokens ?? {};
    const at = after.tokens ?? {};
    const inputTokens = sub(at.input, bt.input);
    const outputTokens = sub(at.output, bt.output);
    const cacheReadTokens = sub(at.cacheRead, bt.cacheRead);
    const cacheWriteTokens = sub(at.cacheWrite, bt.cacheWrite);
    const totalCost = sub(after.cost, before.cost);
    if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens && totalCost === 0) {
      return undefined;
    }
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalCost,
    };
  }

  private getModelRuntime(): Promise<PiModelRuntimeLike> {
    if (!this.modelRuntimePromise) {
      this.modelRuntimePromise = (async () => {
        const pi = await this.sdkLoader();
        return await pi.ModelRuntime.create();
      })();
      // Do not poison the cache with a failed startup.
      this.modelRuntimePromise.catch(() => { this.modelRuntimePromise = null; });
    }
    return this.modelRuntimePromise;
  }

  /** Resolve a settings model name to a pi Model object. `provider/id` is looked
   *  up directly; a bare id matches on exact id or a unique `provider/id` suffix.
   *  Returns undefined when unresolvable (caller falls back to the SDK default). */
  private async resolveModel(modelName: string): Promise<unknown | undefined> {
    const raw = modelName.trim();
    if (!raw) return undefined;
    const runtime = await this.getModelRuntime();
    if (raw.includes('/')) {
      const slash = raw.indexOf('/');
      return runtime.getModel(raw.slice(0, slash), raw.slice(slash + 1));
    }
    const available = await runtime.getAvailable();
    const lower = raw.toLowerCase();
    const exact = available.find((m) => m.id.toLowerCase() === lower);
    if (exact) return exact;
    const suffix = `/${lower}`;
    const matches = available.filter((m) => `${m.provider}/${m.id}`.toLowerCase().endsWith(suffix));
    if (matches.length === 1) return matches[0];
    log.warn(`[pi] model not found: ${raw}, using default`);
    return undefined;
  }

  /** SDK sessions do not load the CLI's built-in extensions (pi docs/sdk.md).
   *  Full mode adds codemode and enables it through defaultTools; `+name` adds
   *  to the selection from the user's settings instead of replacing it. The
   *  controlled modes pass an explicit allowlist, so they are unaffected. */
  private async buildFullModeResources(
    pi: PiSdkModule,
    workDir: string,
  ): Promise<Record<string, unknown>> {
    if (!pi.DefaultResourceLoader || !pi.getAgentDir || !pi.createCodemodeExtension) return {};
    const resourceLoader = new pi.DefaultResourceLoader({
      cwd: workDir,
      agentDir: pi.getAgentDir(),
      extensionFactories: [pi.createCodemodeExtension()],
    });
    await resourceLoader.reload();
    const resources: Record<string, unknown> = { resourceLoader };
    const settingsManager = pi.SettingsManager?.create(workDir);
    if (settingsManager) {
      settingsManager.applyOverrides({ defaultTools: ['+codemode'] });
      resources.settingsManager = settingsManager;
    }
    return resources;
  }

  /** Production session factory: createAgentSession via dynamic import, with
   *  resume-by-id (SessionManager.list → open) falling back to a silent new session. */
  private async createDefaultSession(opts: PiSessionOptions): Promise<PiSessionLike> {
    const pi = await this.sdkLoader();

    let model: unknown;
    if (opts.model) model = await this.resolveModel(opts.model);

    let sessionManager: unknown;
    if (opts.sessionId) {
      try {
        const sessions = await pi.SessionManager.list(opts.workDir);
        const hit = sessions.find((s) => s.id === opts.sessionId);
        if (hit) {
          sessionManager = pi.SessionManager.open(hit.path);
        } else {
          log.info(`[pi] session ${opts.sessionId} not found, starting new session`);
        }
      } catch (err) {
        log.warn(`[pi] resume failed, starting new session: ${(err as Error).message}`);
      }
    }
    if (!sessionManager) sessionManager = pi.SessionManager.create(opts.workDir);

    const sessionOpts: Record<string, unknown> = {
      cwd: opts.workDir,
      sessionManager,
    };
    if (model) sessionOpts.model = model;
    if (opts.thinkingLevel) sessionOpts.thinkingLevel = opts.thinkingLevel;
    if (opts.tools) sessionOpts.tools = opts.tools;
    // Exclusions (e.g. ask_question on the controlled modes) are decided per
    // mode by execute(); full mode passes none so pi settings rule entirely.
    if (opts.excludeTools) sessionOpts.excludeTools = opts.excludeTools;
    if (!opts.tools) {
      try {
        Object.assign(sessionOpts, await this.buildFullModeResources(pi, opts.workDir));
      } catch (err) {
        log.warn(`[pi] full mode 扩展加载失败: ${(err as Error).message}`);
      }
    }

    const { session } = await pi.createAgentSession(sessionOpts);
    // Extensions start on session_start; the CLI binds them implicitly. Without
    // this, codemode stays unregistered even when defaultTools names it.
    const bind = (session as { bindExtensions?: PiSessionLike['bindExtensions'] }).bindExtensions;
    if (!opts.tools && typeof bind === 'function') {
      try {
        await bind.call(session, {});
      } catch (err) {
        log.warn(`[pi] 扩展绑定失败: ${(err as Error).message}`);
      }
    }
    return session as unknown as PiSessionLike;
  }
}
