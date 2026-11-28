/**
 * Turns a roster file into an extraction, trying one input route after another. Shared by client/roster-parse and
 * scripts/roster-eval.mjs, so the eval measures exactly what users get.
 *
 * Routes for a PDF, in order:
 * - file:   the original PDF. Models that read PDFs see the page itself, as with a screenshot. Not redacted, so only
 *           when ROSTER_LLM_ALLOW_RAW_FILES is on.
 * - text:   the text layer, rows rebuilt with " | " between columns, redacted. Needs a real text layer.
 * - images: the scan embedded in each page (scanned PDFs only; there is no page renderer in Nhost functions).
 * A photo or screenshot goes as the file.
 *
 * A route that returns no usable flights moves on to the next, as does an invalid reply or a refusal of that input.
 * The period printed in the PDF text is found here, given to the model and checked against its dates.
 */
import { RosterImportError } from './rosterErrors.js';
import { extractRosterDuties, type RosterLlmInput, type RosterLlmResult } from './rosterLlm.js';
import { extractPdfPageImages, extractPdfText } from './rosterPdf.js';
import { applyRosterPeriod, detectRosterPeriod, type RosterPeriod } from './rosterPeriod.js';
import { redactRosterText } from './rosterRedact.js';
import { completeLegCount } from './rosterSchema.js';

export type RosterRoute = 'file' | 'text' | 'images';

export const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);

const MAX_PDF_PAGES = 20;
/** Below this, a PDF is treated as a scan with no usable text layer. */
const MIN_TEXT_CHARS = 200;
/** A route after the first only starts with at least this long left before the deadline. */
const MIN_ROUTE_MS = 20_000;
/**
 * A route with others still to try gets at most this much, so a slow read of the whole PDF cannot use up the time
 * the redacted text needs. A route that runs out of its share moves on to the next.
 */
const ROUTE_SHARE_MS = 45_000;
/** Without a deadline from the caller, the whole read must end within this (the action times out at 90s). */
const DEFAULT_READ_MS = 80_000;

export interface RosterReadOptions {
  allowRawFiles: boolean;
  /** The crew member's date, YYYY-MM-DD. */
  today: string;
  /** Epoch ms by which the read must end. */
  deadlineAt?: number;
  /** Only these routes, in this order (the eval runs one route at a time). */
  routes?: RosterRoute[];
}

export interface RosterRead {
  result: RosterLlmResult;
  input: RosterLlmInput;
  route: RosterRoute;
  pages: number | null;
  redactedLines: number;
  /** Every route tried, in order. */
  attempts: RosterRoute[];
  period: RosterPeriod | null;
  /** Legs the period check moved into the period, and legs it flagged for review. */
  periodMoved: number;
  periodFlagged: number;
}

/** Errors that belong to this input (too big, refused, unreadable): the next route may still work. */
function nextRouteMayWork(error: unknown): error is RosterImportError {
  if (!(error instanceof RosterImportError) || error.retryable) return false;
  if (error.code === 'ROSTER_PARSE_INVALID' || error.code === 'ROSTER_FILE_TOO_LARGE') return true;
  // A provider refusal of this content (403 moderation, 400 unsupported input). Not a bad key or no credits.
  return error.code === 'ROSTER_PARSER_UNAVAILABLE' && error.providerStatus !== null && ![401, 402].includes(error.providerStatus);
}

function defaultRoutes(allowRawFiles: boolean): RosterRoute[] {
  return allowRawFiles ? ['file', 'text', 'images'] : ['text', 'images'];
}

export async function readRoster(bytes: Buffer, mimeType: string, options: RosterReadOptions): Promise<RosterRead> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_READ_MS;
  const base = { today: options.today, deadlineAt };

  if (IMAGE_MIME_TYPES.has(mimeType)) {
    const input: RosterLlmInput = { kind: 'file', mimeType, bytes };
    const result = await extractRosterDuties(input, base);
    return { result, input, route: 'file', pages: null, redactedLines: 0, attempts: ['file'], period: null, periodMoved: 0, periodFlagged: 0 };
  }
  if (mimeType !== 'application/pdf') {
    throw new RosterImportError('ROSTER_FILE_UNSUPPORTED', `Unsupported type ${mimeType}`, 415);
  }

  let extracted: { text: string; pages: number } | null = null;
  try {
    extracted = await extractPdfText(bytes, MAX_PDF_PAGES);
  } catch (error) {
    if (error instanceof RosterImportError) throw error;
    // pdf.js could not open it. A model reading the file itself may still manage.
    if (!options.allowRawFiles) throw new RosterImportError('ROSTER_PARSE_INVALID', 'PDF could not be opened');
  }

  const hasText = Boolean(extracted && extracted.text.replace(/\s/g, '').length >= MIN_TEXT_CHARS);
  // Read from the unredacted text: it stays on the server, and a header row with a name would otherwise hide it.
  const period = extracted ? detectRosterPeriod(extracted.text, options.today) : null;
  const context = { ...base, period };
  const routes = (options.routes ?? defaultRoutes(options.allowRawFiles)).filter((route) => route !== 'file' || options.allowRawFiles);

  const attempts: RosterRoute[] = [];
  let lastError: RosterImportError | null = null;
  let empty: RosterRead | null = null;

  for (const [index, route] of routes.entries()) {
    if (attempts.length && deadlineAt - Date.now() < MIN_ROUTE_MS) break;
    const isLast = index === routes.length - 1;
    const routeContext = { ...context, deadlineAt: isLast ? deadlineAt : Math.min(deadlineAt, Date.now() + ROUTE_SHARE_MS) };

    let input: RosterLlmInput;
    let redactedLines = 0;
    if (route === 'file') {
      input = { kind: 'file', mimeType, bytes };
    } else if (route === 'text') {
      if (!hasText || !extracted) continue;
      const redacted = redactRosterText(extracted.text);
      input = { kind: 'text', text: redacted.text };
      redactedLines = redacted.redactedLines;
    } else {
      const images = await extractPdfPageImages(bytes, MAX_PDF_PAGES);
      if (!images.length) continue;
      input = { kind: 'images', images: images.map((image) => ({ mimeType: 'image/png' as const, bytes: image })) };
    }

    attempts.push(route);
    let result: RosterLlmResult;
    try {
      result = await extractRosterDuties(input, routeContext);
    } catch (error) {
      const outOfShare = error instanceof RosterImportError && error.code === 'ROSTER_PARSER_TIMEOUT' && !isLast;
      if (outOfShare || nextRouteMayWork(error)) {
        lastError = error as RosterImportError;
        continue;
      }
      throw error;
    }

    const checked = applyRosterPeriod(result.extraction, period);
    const read: RosterRead = {
      result: { ...result, extraction: checked.extraction },
      input,
      route,
      pages: extracted?.pages ?? null,
      redactedLines,
      attempts,
      period,
      periodMoved: checked.moved,
      periodFlagged: checked.flagged,
    };
    if (completeLegCount(checked.extraction) > 0) return read;
    // A month of leave reads as no flights too, so an empty read is kept and returned if nothing better comes.
    empty ??= read;
  }

  if (empty) return { ...empty, attempts };
  if (lastError) throw lastError;
  throw new RosterImportError('ROSTER_TEXT_UNAVAILABLE', 'PDF has no text layer');
}
