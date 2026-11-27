import { RosterImportError } from './rosterErrors.js';
import {
  ROSTER_EXTRACTION_INSTRUCTIONS,
  ROSTER_EXTRACTION_SCHEMA,
  validateExtraction,
  type RosterExtraction,
} from './rosterSchema.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
/**
 * One provider attempt. The app owns retries (backoff, a 60s budget, Cancel), so each attempt must end well inside
 * that budget and under the parseRoster action timeout. ROSTER_LLM_ATTEMPT_TIMEOUT_MS overrides it.
 */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 45_000;
/** Hasura actions drop 5xx bodies, so the app never sees the error code. 422 still carries it. */
const FORWARDED_ERROR = 422;
/** A month of duties fits in this. A larger cap makes free hosts reject or stall the call. */
const MAX_OUTPUT_TOKENS = 4_096;

export type RosterLlmInput =
  | { kind: 'text'; text: string }
  | { kind: 'file'; mimeType: string; bytes: Buffer };

export interface RosterLlmResult {
  extraction: RosterExtraction;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function env(name: string): string {
  return unquote(process.env[name] ?? '');
}

/** "a,b", "'a,b'" or "'a','b'" all give [a, b]: quotes around the whole list or each item are dropped. */
function csv(value: string | undefined): string[] {
  return unquote(value ?? '')
    .split(',')
    .map((item) => unquote(item))
    .filter(Boolean);
}

/**
 * Roster reading goes through OpenRouter: OPENROUTER_API_KEY and ROSTER_LLM_MODELS (a comma-separated list, first
 * choice first) must both be set. ROSTER_LLM_PROVIDER='none' turns roster reading off; anything else ('openrouter',
 * empty, or a leftover value) uses OpenRouter when it's configured.
 */
export function rosterLlmConfig() {
  const requested = env('ROSTER_LLM_PROVIDER').toLowerCase();
  /** Sending the raw file skips redaction, so it must only be enabled when the route does not train on inputs. */
  const allowRawFiles = env('ROSTER_LLM_ALLOW_RAW_FILES').toLowerCase() === 'true';
  const apiKey = env('OPENROUTER_API_KEY');
  const models = csv(process.env.ROSTER_LLM_MODELS);
  if (requested === 'none') {
    return { provider: 'none' as const, enabled: false, apiKey: '', models: [] as string[], allowRawFiles };
  }
  return { provider: 'openrouter' as const, enabled: Boolean(apiKey && models.length), apiKey, models, allowRawFiles };
}

/** Rosters often print day and month only; the model needs today to pick the year. */
function todayLine(): string {
  return `Today's date: ${new Date().toISOString().slice(0, 10)}`;
}

function openRouterContent(input: RosterLlmInput) {
  if (input.kind === 'text') {
    return `${todayLine()}\n--- ROSTER TEXT ---\n${input.text}`;
  }
  const data = input.bytes.toString('base64');
  if (input.mimeType === 'application/pdf') {
    return [
      { type: 'text', text: `${todayLine()}\nExtract the duties from this roster PDF.` },
      { type: 'file', file: { filename: 'roster.pdf', file_data: `data:application/pdf;base64,${data}` } },
    ];
  }
  return [
    { type: 'text', text: `${todayLine()}\nExtract the duties from this roster image.` },
    { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${data}` } },
  ];
}

function openRouterBody(models: string[], input: RosterLlmInput) {
  return {
    models,
    messages: [
      { role: 'system', content: ROSTER_EXTRACTION_INSTRUCTIONS },
      { role: 'user', content: openRouterContent(input) },
    ],
    provider: { data_collection: 'deny' },
    max_tokens: MAX_OUTPUT_TOKENS,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'roster_extraction', strict: true, schema: ROSTER_EXTRACTION_SCHEMA },
    },
  };
}

type OpenRouterError = { code?: number | string; message?: string };

type OpenRouterResponse = {
  model?: string;
  error?: OpenRouterError;
  choices?: { message?: { content?: string | Array<{ text?: string }> }; error?: OpenRouterError }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

function attemptTimeoutMs(): number {
  const value = Number(env('ROSTER_LLM_ATTEMPT_TIMEOUT_MS'));
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_ATTEMPT_TIMEOUT_MS;
}

/** Busy, rate-limited or briefly down: worth another try with the same file. 400, 401, 403 and 413 are not. */
export const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** One attempt. A timeout or a dropped connection comes back as a retryable roster error. */
async function callOnce(url: string, headers: Record<string, string>, body: unknown, label: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), attemptTimeoutMs());
  try {
    return await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new RosterImportError('ROSTER_PARSER_TIMEOUT', `${label} request timed out`, FORWARDED_ERROR, { retryable: true, providerStatus: 408 });
    }
    throw new RosterImportError('ROSTER_PARSER_TIMEOUT', `${label} connection failed`, FORWARDED_ERROR, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

const PROVIDER_REASON_LIMIT = 200;

/** A short one-line provider message is safe to log. Longer text can be the roster, so it is dropped. */
function safeProviderReason(body: string): string | null {
  let message = '';
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const detail = parsed?.error;
    if (typeof detail === 'string') message = detail;
    else if (detail && typeof detail === 'object' && typeof detail.message === 'string') message = detail.message;
    else if (typeof parsed?.message === 'string') message = parsed.message;
  } catch {
    return null;
  }
  const reason = message.trim();
  if (!reason || reason.length > PROVIDER_REASON_LIMIT || /[\r\n]/.test(reason)) return null;
  return reason;
}

/** Retry-After as seconds (number or HTTP date). Capped so one header can't hold a read for minutes. */
function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const value = Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(value) && value > 0 ? Math.min(Math.ceil(value), 60) : null;
}

/** Maps a provider status (HTTP, or the code in an error body) to a roster error. */
function failureFor(status: number, reason: string | null, label: string, retryAfter: number | null): RosterImportError {
  const detail = reason ? `${label} refused the request (${status}): ${reason}` : `${label} request failed with status ${status}`;
  if (status === 429) {
    return new RosterImportError('ROSTER_PARSER_BUSY', reason ? `${label} rate limit reached: ${reason}` : `${label} rate limit reached`, FORWARDED_ERROR, {
      retryable: true,
      retryAfterSeconds: retryAfter,
      providerStatus: status,
    });
  }
  if (RETRYABLE_STATUSES.has(status)) {
    return new RosterImportError('ROSTER_PARSER_TIMEOUT', detail, FORWARDED_ERROR, { retryable: true, retryAfterSeconds: retryAfter, providerStatus: status });
  }
  if (status === 413) {
    return new RosterImportError('ROSTER_FILE_TOO_LARGE', detail, FORWARDED_ERROR, { providerStatus: status });
  }
  return new RosterImportError('ROSTER_PARSER_UNAVAILABLE', detail, FORWARDED_ERROR, { providerStatus: status });
}

async function providerFailure(response: Response, label: string): Promise<RosterImportError> {
  const reason = safeProviderReason(await response.text().catch(() => ''));
  return failureFor(response.status, reason, label, retryAfterSeconds(response.headers.get('retry-after')));
}

/**
 * OpenRouter can answer 200 with an `error` object instead of choices (a provider failed after routing), at the top
 * level or on the choice. That is a failure with the code it carries, not an empty extraction.
 */
function embeddedFailure(payload: OpenRouterResponse, label: string): RosterImportError | null {
  const error = payload.error ?? payload.choices?.[0]?.error;
  if (!error) return null;
  const status = typeof error.code === 'number' ? error.code : Number(error.code);
  const message = typeof error.message === 'string' ? error.message.trim() : '';
  const reason = message && message.length <= PROVIDER_REASON_LIMIT && !/[\r\n]/.test(message) ? message : null;
  return failureFor(Number.isFinite(status) ? status : 502, reason, label, null);
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return trimmed ? JSON.parse(trimmed) : null;
  } catch {
    return null;
  }
}

function openRouterResult(payload: OpenRouterResponse, fallbackModel: string): RosterLlmResult | null {
  const content = payload.choices?.[0]?.message?.content;
  const text = typeof content === 'string' ? content : content?.map((part) => part.text ?? '').join('');
  const extraction = validateExtraction(parseJsonText(text ?? ''));
  if (!extraction) return null;
  return {
    extraction,
    model: payload.model || fallbackModel,
    inputTokens: payload.usage?.prompt_tokens ?? null,
    outputTokens: payload.usage?.completion_tokens ?? null,
  };
}

export async function extractRosterDuties(input: RosterLlmInput): Promise<RosterLlmResult> {
  const config = rosterLlmConfig();
  if (!config.enabled) {
    throw new RosterImportError('ROSTER_PARSER_UNAVAILABLE', 'Roster LLM is not configured', FORWARDED_ERROR);
  }

  return extractWithOpenRouter(input, config.apiKey, config.models);
}

async function extractWithOpenRouter(input: RosterLlmInput, apiKey: string, models: string[]): Promise<RosterLlmResult> {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  const response = await callOnce(OPENROUTER_URL, headers, openRouterBody(models, input), 'OpenRouter');
  if (!response.ok) throw await providerFailure(response, 'OpenRouter');

  const payload = (await response.json()) as OpenRouterResponse;
  const embedded = embeddedFailure(payload, 'OpenRouter');
  if (embedded) throw embedded;
  const result = openRouterResult(payload, models[0]);
  if (result) return result;

  const remaining = models.slice(1);
  if (!remaining.length) {
    throw new RosterImportError('ROSTER_PARSE_INVALID', 'OpenRouter returned no valid extraction');
  }

  const retry = await callOnce(OPENROUTER_URL, headers, openRouterBody(remaining, input), 'OpenRouter');
  if (!retry.ok) throw await providerFailure(retry, 'OpenRouter');
  const retryPayload = (await retry.json()) as OpenRouterResponse;
  const retryEmbedded = embeddedFailure(retryPayload, 'OpenRouter');
  if (retryEmbedded) throw retryEmbedded;
  const retryResult = openRouterResult(retryPayload, remaining[0]);
  if (!retryResult) {
    throw new RosterImportError('ROSTER_PARSE_INVALID', 'OpenRouter returned no valid extraction');
  }
  return retryResult;
}
