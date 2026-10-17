/**
 * Text-level secret scrubbing.
 *
 * `redactSecrets` in ilink/client.ts masks by FIELD name, which covers structured API
 * payloads (aes_key, url). It cannot see a credential that arrives as message TEXT —
 * `/summarizer <endpoint>|<model>|<key>` is exactly that case. These helpers cover the
 * text path: they are applied to inbound debug logs so a pasted key never reaches
 * bridge-run.log.
 */

/** Prefixed API keys: sk-…, oc_…, pk-…, rk-…, ak_…. Length floor keeps prose/ids safe. */
const PREFIXED_KEY = /\b((?:sk|oc|pk|rk|ak)[-_][A-Za-z0-9_-]{12,})/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const ASSIGNED = /\b(api[_-]?key|apikey|access[_-]?token|secret)\s*[=:]\s*["']?([A-Za-z0-9._~+/=-]{12,})/gi;

/** Replace anything that looks like a credential with `<prefix>***`. */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(PREFIXED_KEY, (match, key: string) => `${key.slice(0, 3)}***`)
    .replace(BEARER, (_match, head: string) => `${head}***`)
    .replace(ASSIGNED, (_match, name: string) => `${name}=***`);
}

/** Display form for a stored key: enough to recognise which key it is, never enough
 *  to use it. Empty/absent values render as a phrase, not an empty string. */
export function maskSecret(secret: string | undefined | null): string {
  if (!secret) return '未设置';
  const trimmed = secret.trim();
  if (!trimmed) return '未设置';
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 4)}…len${trimmed.length}`;
}
