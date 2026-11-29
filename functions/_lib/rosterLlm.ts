import { RosterImportError } from './rosterErrors.js';
import {
  ROSTER_EXTRACTION_INSTRUCTIONS,
  ROSTER_EXTRACTION_SCHEMA,
  validateExtraction,
  type RosterExtraction,
} from './rosterSchema.js';
import type { RosterPeriod } from './rosterPeriod.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
/**
 * One provider attempt. The app owns retries (backoff, a 60s budget, Cancel), so an attempt leaves room for a second
 * model inside the read's deadline. ROSTER_LLM_ATTEMPT_TIMEOUT_MS overrides it.
 */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
/** Hasura actions drop 5xx bodies, so the app never sees the error code. 422 still carries it. */
const FORWARDED_ERROR = 422;
/**
 * Room for a busy month: a leg is about 70–80 tokens of JSON, so 4,096 cut off after about 50 legs and the clipped
 * reply read as invalid. Only the tokens written are billed.
 */
const MAX_OUTPUT_TOKENS = 12_000;
/** A model after the first is only tried while at least this long is left before the read's deadline. */
const MIN_ATTEMPT_MS = 12_000;
/** Without a deadline from the caller, one call may run this long in all (inside the app's 60s read budget). */
const DEFAULT_READ_MS = 50_000;

/** What the read knows beyond the file: the crew member's date, the period printed on the roster, the deadline. */
export interface RosterReadContext {
  /** YYYY-MM-DD in the crew member's zone. Defaults to the UTC date. */
  today?: string;
  /** Read from the PDF text by the server, when it found one. */
  period?: RosterPeriod | null;
  /** Epoch ms after which no attempt may still be running. */
  deadlineAt?: number;
  /** Cancels the call, e.g. when another route already won the race. */
  signal?: AbortSignal;
}

export type RosterLlmInput =
  | { kind: 'text'; text: string }
  | { kind: 'file'; mimeType: string; bytes: Buffer }
  | { kind: 'images'; images: { mimeType: 'image/png'; bytes: Buffer }[] };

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

/**
 * Rosters often print day and month only. Today supplies a missing year; the month comes from the printed period,
 * which may be the month after today. A period the server read from the PDF text is passed on as a fact.
 */
function contextLines(context: RosterReadContext): string {
  const lines = [
    `Today's date: ${context.today ?? new Date().toISOString().slice(0, 10)} (the crew member's local date)`,
    'Use today only to choose a year when the roster does not print one. The month comes from a planning period, roster period, or month heading on the roster, even when that month is after today.',
  ];
  if (context.period) {
    lines.push(
      `Roster period printed on this roster: ${context.period.start} to ${context.period.end}. Date every duty inside it, except carry-in or carry-out days the page shows outside it.`,
    );
  }
  return lines.join('\n');
}

function openRouterContent(input: RosterLlmInput, context: RosterReadContext) {
  if (input.kind === 'text') {
    return `${contextLines(context)}\n--- ROSTER TEXT ---\n${input.text}`;
  }
  if (input.kind === 'images') {
    return [
      { type: 'text', text: `${contextLines(context)}\nExtract the duties from these roster page images, in page order.` },
      ...input.images.map((image) => ({
        type: 'image_url',
        image_url: { url: `data:${image.mimeType};base64,${image.bytes.toString('base64')}` },
      })),
    ];
  }
  const data = input.bytes.toString('base64');
  if (input.mimeType === 'application/pdf') {
    return [
      { type: 'text', text: `${contextLines(context)}\nExtract the duties from this roster PDF.` },
      { type: 'file', file: { filename: 'roster.pdf', file_data: `data:application/pdf;base64,${data}` } },
    ];
  }
  return [
    { type: 'text', text: `${contextLines(context)}\nExtract the duties from this roster image.` },
    { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${data}` } },
  ];
}

function openRouterBody(models: string[], input: RosterLlmInput, context: RosterReadContext) {
  return {
    models,
    messages: [
      { role: 'system', content: ROSTER_EXTRACTION_INSTRUCTIONS },
      { role: 'user', content: openRouterContent(input, context) },
    ],
    // Hosts that keep no inputs, fastest first. require_parameters is left off: it would drop a model that cannot take
    // `reasoning` (gpt-4.1-mini) instead of letting it ignore the setting.
    provider: { data_collection: 'deny', sort: 'throughput' },
    // Reading a roster needs little thought. Unbounded thinking made the same file fast one time and time out the
    // next, and its tokens count against max_tokens. `exclude` keeps the thinking out of the reply.
    reasoning: { effort: 'low', exclude: true },
    max_tokens: MAX_OUTPUT_TOKENS,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'roster_extraction', strict: true, schema: ROSTER_EXTRACTION_SCHEMA },
    },
  };
}

type OpenRouterError = { code?: number | string; message?: string; metadata?: { provider_name?: unknown } };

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
/** A provider reply, read in full. */
type ProviderReply = { ok: boolean; status: number; retryAfter: string | null; body: string };

/**
 * One attempt, body included. OpenRouter answers 200 at once and keeps the connection open (whitespace keep-alives)
 * while the model writes, so a timeout that stopped at the headers left the real wait unbounded. The timer runs
 * until the last byte. A timeout or a dropped connection comes back as a retryable roster error.
 */
async function callOnce(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  label: string,
  timeoutMs: number,
  cancel?: AbortSignal,
): Promise<ProviderReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onCancel = () => controller.abort();
  cancel?.addEventListener('abort', onCancel, { once: true });
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, retryAfter: response.headers.get('retry-after'), body: text };
  } catch (error) {
    if (cancel?.aborted) {
      throw new RosterImportError('ROSTER_PARSER_TIMEOUT', `${label} request cancelled`, FORWARDED_ERROR, { retryable: true });
    }
    if (error instanceof Error && (error.name === 'AbortError' || controller.signal.aborted)) {
      throw new RosterImportError('ROSTER_PARSER_TIMEOUT', `${label} request timed out`, FORWARDED_ERROR, { retryable: true, providerStatus: 408 });
    }
    throw new RosterImportError('ROSTER_PARSER_TIMEOUT', `${label} connection failed`, FORWARDED_ERROR, { retryable: true });
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener('abort', onCancel);
  }
}

const PROVIDER_REASON_LIMIT = 200;

/** A short one-line provider message is safe to log. Longer text can be the roster, so it is dropped. */
/** OpenRouter's error message, kept only when it is short and one line (a long one may echo the roster). */
function safeReason(message: unknown): string | null {
  const reason = typeof message === 'string' ? message.trim() : '';
  if (!reason || reason.length > PROVIDER_REASON_LIMIT || /[\r\n]/.test(reason)) return null;
  return reason;
}

/** The upstream provider OpenRouter names in an error's metadata (never the flagged input it may also carry). */
function providerNameOf(error: OpenRouterError | undefined): string | null {
  const name = error?.metadata?.provider_name;
  return typeof name === 'string' && name.length <= 60 ? name : null;
}

function safeProviderBody(body: string): { reason: string | null; providerName: string | null } {
  try {
    const parsed = JSON.parse(body) as { error?: OpenRouterError | string; message?: unknown };
    const detail = parsed?.error;
    if (typeof detail === 'string') return { reason: safeReason(detail), providerName: null };
    if (detail && typeof detail === 'object') return { reason: safeReason(detail.message), providerName: providerNameOf(detail) };
    return { reason: safeReason(parsed?.message), providerName: null };
  } catch {
    return { reason: null, providerName: null };
  }
}

/** Retry-After as seconds (number or HTTP date). Capped so one header can't hold a read for minutes. */
function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const value = Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(value) && value > 0 ? Math.min(Math.ceil(value), 60) : null;
}

type FailureContext = { providerName?: string | null; model?: string | null };

/** Maps a provider status (HTTP, or the code in an error body) to a roster error. */

function failureFor(
  status: number,
  reason: string | null,
  label: string,
  retryAfter: number | null,
  context: FailureContext = {},
): RosterImportError {
  const detail = reason ? `${label} refused the request (${status}): ${reason}` : `${label} request failed with status ${status}`;
  if (status === 429) {
    return new RosterImportError('ROSTER_PARSER_BUSY', reason ? `${label} rate limit reached: ${reason}` : `${label} rate limit reached`, FORWARDED_ERROR, {
      retryable: true,
      retryAfterSeconds: retryAfter,
      providerStatus: status,
      ...context,
    });
  }
  if (RETRYABLE_STATUSES.has(status)) {
    return new RosterImportError('ROSTER_PARSER_TIMEOUT', detail, FORWARDED_ERROR, { retryable: true, retryAfterSeconds: retryAfter, providerStatus: status, ...context });
  }
  if (status === 413) {
    return new RosterImportError('ROSTER_FILE_TOO_LARGE', detail, FORWARDED_ERROR, { providerStatus: status, ...context });
  }
  return new RosterImportError('ROSTER_PARSER_UNAVAILABLE', detail, FORWARDED_ERROR, { providerStatus: status, ...context });
}

function providerFailure(reply: ProviderReply, label: string, model: string): RosterImportError {
  const { reason, providerName } = safeProviderBody(reply.body);
  return failureFor(reply.status, reason, label, retryAfterSeconds(reply.retryAfter), { providerName, model });
}

/**
 * OpenRouter can answer 200 with an `error` object instead of choices (a provider failed after routing), at the top
 * level or on the choice. That is a failure with the code it carries, not an empty extraction.
 */
function embeddedFailure(payload: OpenRouterResponse, label: string, model: string): RosterImportError | null {
  const error = payload.error ?? payload.choices?.[0]?.error;
  if (!error) return null;
  const status = typeof error.code === 'number' ? error.code : Number(error.code);
  return failureFor(Number.isFinite(status) ? status : 502, safeReason(error.message), label, null, {
    providerName: providerNameOf(error),
    model,
  });
}

function parseReply(body: string): OpenRouterResponse | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as OpenRouterResponse) : null;
  } catch {
    return null;
  }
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

export async function extractRosterDuties(input: RosterLlmInput, context: RosterReadContext = {}): Promise<RosterLlmResult> {
  const config = rosterLlmConfig();
  if (!config.enabled) {
    throw new RosterImportError('ROSTER_PARSER_UNAVAILABLE', 'Roster LLM is not configured', FORWARDED_ERROR);
  }

  return extractWithOpenRouter(input, config.apiKey, config.models, context);
}

/**
 * Refusals that belong to one model or its provider: a moderation or Terms of Service block (403), a request that
 * model cannot take (400, 404, 413, 422) or a legal block (451). OpenRouter does not fall back to the next model in
 * `models` on these, so the next model gets a request of its own. 401 (bad key) and 402 (no credits) are the
 * account's, and busy statuses already went through OpenRouter's own fallback; both end the read.
 */
const MODEL_REFUSAL_STATUSES = new Set([400, 403, 404, 413, 422, 451]);


/**
 * Tries the models in order. Each request lists the model and the ones after it, so OpenRouter can still fall back
 * on outages; a refusal or an unusable reply moves on to the next model by itself.
 */
async function extractWithOpenRouter(
  input: RosterLlmInput,
  apiKey: string,
  models: string[],
  context: RosterReadContext,
): Promise<RosterLlmResult> {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  const deadlineAt = context.deadlineAt ?? Date.now() + DEFAULT_READ_MS;
  let lastError: RosterImportError | null = null;

  for (let index = 0; index < models.length; index += 1) {
    if (context.signal?.aborted) break;
    const remaining = deadlineAt - Date.now();
    if (index > 0 && remaining < MIN_ATTEMPT_MS) break;
    if (remaining <= 0) {
      throw new RosterImportError('ROSTER_PARSER_TIMEOUT', 'OpenRouter read ran out of time', FORWARDED_ERROR, { retryable: true });
    }
    const model = models[index];
    const chain = models.slice(index);
    const response = await callOnce(
      OPENROUTER_URL,
      headers,
      openRouterBody(chain, input, context),
      'OpenRouter',
      Math.min(attemptTimeoutMs(), remaining),
      context.signal,
    );
    if (!response.ok) {
      const failure = providerFailure(response, 'OpenRouter', model);
      if (!MODEL_REFUSAL_STATUSES.has(response.status)) throw failure;
      lastError = failure;
      continue;
    }

    const payload = parseReply(response.body);
    if (!payload) {
      lastError = new RosterImportError('ROSTER_PARSE_INVALID', 'OpenRouter reply was not JSON', FORWARDED_ERROR, { model });
      continue;
    }
    const embedded = embeddedFailure(payload, 'OpenRouter', payload.model || model);
    if (embedded) {
      if (embedded.retryable || !MODEL_REFUSAL_STATUSES.has(embedded.providerStatus ?? 0)) throw embedded;
      lastError = embedded;
      continue;
    }
    const result = openRouterResult(payload, model);
    if (result) return result;
    lastError = new RosterImportError('ROSTER_PARSE_INVALID', 'OpenRouter returned no valid extraction', FORWARDED_ERROR, {
      model: payload.model || model,
    });
  }

  throw lastError ?? new RosterImportError('ROSTER_PARSE_INVALID', 'OpenRouter returned no valid extraction');
}
