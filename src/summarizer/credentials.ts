import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { SummarizerConfig } from '../config.js';
import { DEFAULT_SUMMARIZER_MODEL, DEFAULT_SUMMARIZER_PROVIDER } from '../config.js';

/** Everything one summarizer request needs. Never logged, never written back. */
export interface SummarizerCredentials {
  endpoint: string;
  model: string;
  apiKey: string;
  /** Which provider the credentials came from, for user-facing status only. */
  source: string;
}

function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `~/.pi/agent/auth.json` → `{ "opencode-go": { "type": "api_key", "key": "oc_…" } }` */
export function readPiKey(provider: string): string | undefined {
  const auth = readJson(join(piAgentDir(), 'auth.json'));
  const entry = auth?.[provider] as { key?: unknown; apiKey?: unknown } | undefined;
  const key = entry?.key ?? entry?.apiKey;
  return typeof key === 'string' && key.trim() ? key.trim() : undefined;
}

interface CatalogModel {
  id?: unknown;
  baseUrl?: unknown;
  api?: unknown;
}

/** Both pi catalogs carry the same shape under different roots: `models.json` nests
 *  providers under `providers`, `models-store.json` is the providers map itself. */
function catalogProvider(provider: string): { baseUrl?: string; models: CatalogModel[] } | null {
  const dir = piAgentDir();
  const candidates: Array<Record<string, unknown> | null> = [
    readJson(join(dir, 'models-store.json')),
    (() => {
      const models = readJson(join(dir, 'models.json'));
      return (models?.providers ?? null) as Record<string, unknown> | null;
    })(),
  ];

  for (const root of candidates) {
    const entry = root?.[provider] as { baseUrl?: unknown; models?: unknown } | undefined;
    if (!entry) continue;
    const models = Array.isArray(entry.models) ? (entry.models as CatalogModel[]) : [];
    return {
      baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : undefined,
      models,
    };
  }
  return null;
}

/** Resolve a provider name from the local pi catalog into a usable base URL. */
export function resolveProviderEndpoint(provider: string, model = ''): string | undefined {
  const found = catalogProvider(provider);
  if (!found) return undefined;
  const wanted = model.toLowerCase();
  const modelMatch = wanted ? found.models.find((m) => String(m.id ?? '').toLowerCase() === wanted) : undefined;
  const fromModel = typeof modelMatch?.baseUrl === 'string' ? modelMatch.baseUrl : undefined;
  return fromModel || found.baseUrl;
}

/** The model ids a provider advertises locally; used for error messages. */
export function providerModels(provider: string): string[] {
  const found = catalogProvider(provider);
  return (found?.models ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
}

/** Reduce an endpoint to the OpenAI-compatible chat-completions URL. Accepts
 *  `…/v1`, `…/v1/`, a bare origin, or a full `…/chat/completions` URL. */
export function chatCompletionsUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Turn the stored config into live credentials.
 *
 * Precedence:
 *  1. `enabled: false` → off, regardless of anything else.
 *  2. `{ endpoint, apiKey }` → what `/summarizer` wrote for a pasted key.
 *  3. `{ provider, model }` → key from `~/.pi/agent/auth.json`, endpoint from the local
 *     pi catalog. Nothing secret lives in the bridge config.
 *  4. No endpoint, no provider → the built-in default provider, so the feature works out
 *     of the box on a machine that already has that provider in pi.
 *
 * Returns null when nothing resolves — the caller then keeps the batched Activity path.
 */
export function resolveSummarizerCredentials(
  config: SummarizerConfig | undefined,
): SummarizerCredentials | null {
  if (config?.enabled === false) return null;

  if (config?.apiKey && config.endpoint) {
    return {
      endpoint: config.endpoint.trim().replace(/\/+$/, ''),
      model: config.model || DEFAULT_SUMMARIZER_MODEL,
      apiKey: config.apiKey,
      source: 'config',
    };
  }

  const provider = config?.provider
    || (config?.model && !config.endpoint ? DEFAULT_SUMMARIZER_PROVIDER : undefined)
    || DEFAULT_SUMMARIZER_PROVIDER;
  const model = config?.model || DEFAULT_SUMMARIZER_MODEL;
  const apiKey = config?.apiKey || readPiKey(provider);
  if (!apiKey) return null;
  const endpoint = config?.endpoint || resolveProviderEndpoint(provider, model);
  if (!endpoint) return null;

  return {
    endpoint: endpoint.trim().replace(/\/+$/, ''),
    model,
    apiKey,
    source: config?.provider || config?.model ? provider : `${provider}（默认）`,
  };
}
