/**
 * Turns a roster file into an extraction. Shared by client/roster-parse and scripts/roster-eval.mjs, so the eval
 * measures exactly what users get.
 *
 * A photo or screenshot goes to the model as the image. A PDF is raced two ways at once, and the first read that finds
 * flights wins (the other is cancelled):
 * - file: the original PDF. Models that read PDFs see the page itself, as with a screenshot. Not redacted, so only
 *         when ROSTER_LLM_ALLOW_RAW_FILES is on.
 * - text: the text layer, rows rebuilt with " | " between columns, redacted. Long rosters go as a few page groups in
 *         parallel, so the slowest group sets the time, not the whole month.
 * Only when neither finds flights does the scan embedded in each page go (scanned PDFs; there is no page renderer in
 * Nhost functions).
 *
 * The period printed in the PDF text is found here, given to every request and checked against the model's dates.
 */
import { RosterImportError } from './rosterErrors.js';
import { extractRosterDuties, type RosterLlmInput, type RosterLlmResult, type RosterReadContext } from './rosterLlm.js';
import { extractPdfPageImages, extractPdfText } from './rosterPdf.js';
import { applyRosterPeriod, detectRosterPeriod, type RosterPeriod } from './rosterPeriod.js';
import { redactRosterText } from './rosterRedact.js';
import { completeLegCount, type RosterExtraction } from './rosterSchema.js';

export type RosterRoute = 'file' | 'text' | 'images';

export const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);

const MAX_PDF_PAGES = 20;
/** Below this, a PDF is treated as a scan with no usable text layer. */
const MIN_TEXT_CHARS = 200;
/** The scan route only starts with at least this long left before the deadline. */
const MIN_ROUTE_MS = 15_000;
/** Without a deadline from the caller, the whole read must end within this (inside the app's 60s budget). */
const DEFAULT_READ_MS = 50_000;
/** The text of a long roster goes as at most this many requests at once. */
const MAX_TEXT_GROUPS = 4;
/** Lines from the top of page 1 repeated above every later group, so a month printed only there still applies. */
const HEADER_LINES = 4;
const MAX_WARNINGS = 20;

export interface RosterReadOptions {
  allowRawFiles: boolean;
  /** The crew member's date, YYYY-MM-DD. */
  today: string;
  /** Epoch ms by which the read must end. */
  deadlineAt?: number;
  /** Only these routes (the eval runs one route at a time). */
  routes?: RosterRoute[];
}

export interface RosterRead {
  result: RosterLlmResult;
  input: RosterLlmInput;
  route: RosterRoute;
  pages: number | null;
  redactedLines: number;
  /** Every route started, in order. */
  attempts: RosterRoute[];
  /** Requests the text route made (one per page group). */
  textRequests: number;
  period: RosterPeriod | null;
  /** Legs the period check moved into the period, and legs it flagged for review. */
  periodMoved: number;
  periodFlagged: number;
}

type Outcome = { route: RosterRoute; read?: RosterRead; error?: unknown };

/** Pages to send together: up to MAX_TEXT_GROUPS groups, page 1's header repeated above each later group. */
export function textGroups(pageTexts: string[]): string[] {
  const pages = pageTexts.filter((page) => page.trim());
  if (pages.length <= 1) return pages;
  const size = Math.ceil(pages.length / MAX_TEXT_GROUPS);
  const header = pages[0].split('\n').filter((line) => line.trim()).slice(0, HEADER_LINES).join('\n');
  const groups: string[] = [];
  for (let index = 0; index < pages.length; index += size) {
    const body = pages.slice(index, index + size).join('\n\n');
    groups.push(index === 0 ? body : `${header}\n[roster continues]\n${body}`);
  }
  return groups;
}

function mergeResults(results: RosterLlmResult[]): RosterLlmResult {
  const extraction: RosterExtraction = {
    home_base: results.find((result) => result.extraction.home_base)?.extraction.home_base ?? null,
    duties: results.flatMap((result) => result.extraction.duties),
    warnings: results.flatMap((result) => result.extraction.warnings).slice(0, MAX_WARNINGS),
  };
  const sum = (values: (number | null)[]) => (values.every((value) => value === null) ? null : values.reduce<number>((total, value) => total + (value ?? 0), 0));
  return {
    extraction,
    model: results[0].model,
    inputTokens: sum(results.map((result) => result.inputTokens)),
    outputTokens: sum(results.map((result) => result.outputTokens)),
  };
}

/** Starts every run at once and settles on the first read with flights, cancelling the rest. Runs never reject. */
function raceRoutes(runs: ((signal: AbortSignal) => Promise<Outcome>)[]): Promise<{ winner: RosterRead | null; outcomes: Outcome[] }> {
  if (!runs.length) return Promise.resolve({ winner: null, outcomes: [] });
  const controller = new AbortController();
  return new Promise((resolve) => {
    const outcomes: Outcome[] = [];
    let settled = false;
    for (const run of runs) {
      void run(controller.signal).then((outcome) => {
        outcomes.push(outcome);
        if (settled) return;
        if (outcome.read && completeLegCount(outcome.read.result.extraction) > 0) {
          settled = true;
          controller.abort();
          resolve({ winner: outcome.read, outcomes });
        } else if (outcomes.length === runs.length) {
          settled = true;
          resolve({ winner: null, outcomes });
        }
      });
    }
  });
}

/** When no route found flights: a busy or timed-out route is worth the app's retry; otherwise the clearest refusal. */
function pickError(errors: unknown[]): unknown {
  const retryable = errors.find((error) => error instanceof RosterImportError && error.retryable);
  return retryable ?? errors.find((error) => error instanceof RosterImportError) ?? errors[0];
}

export async function readRoster(bytes: Buffer, mimeType: string, options: RosterReadOptions): Promise<RosterRead> {
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_READ_MS;
  const base: RosterReadContext = { today: options.today, deadlineAt };
  const blank = { redactedLines: 0, textRequests: 0, period: null, periodMoved: 0, periodFlagged: 0 };

  if (IMAGE_MIME_TYPES.has(mimeType)) {
    const input: RosterLlmInput = { kind: 'file', mimeType, bytes };
    const result = await extractRosterDuties(input, base);
    return { ...blank, result, input, route: 'file', pages: null, attempts: ['file'] };
  }
  if (mimeType !== 'application/pdf') {
    throw new RosterImportError('ROSTER_FILE_UNSUPPORTED', `Unsupported type ${mimeType}`, 415);
  }

  let extracted: { text: string; pages: number; pageTexts: string[] } | null = null;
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
  const context: RosterReadContext = { ...base, period };
  const pages = extracted?.pages ?? null;
  const wanted = new Set(options.routes ?? ['file', 'text', 'images']);
  const attempts: RosterRoute[] = [];

  const finish = (route: RosterRoute, input: RosterLlmInput, result: RosterLlmResult, extra: { redactedLines?: number; textRequests?: number } = {}): RosterRead => {
    const checked = applyRosterPeriod(result.extraction, period);
    return {
      ...blank,
      ...extra,
      result: { ...result, extraction: checked.extraction },
      input,
      route,
      pages,
      attempts,
      period,
      periodMoved: checked.moved,
      periodFlagged: checked.flagged,
    };
  };

  const runs: ((signal: AbortSignal) => Promise<Outcome>)[] = [];
  if (wanted.has('file') && options.allowRawFiles) {
    attempts.push('file');
    runs.push(async (signal) => {
      const input: RosterLlmInput = { kind: 'file', mimeType, bytes };
      try {
        return { route: 'file', read: finish('file', input, await extractRosterDuties(input, { ...context, signal })) };
      } catch (error) {
        return { route: 'file', error };
      }
    });
  }
  if (wanted.has('text') && hasText && extracted) {
    attempts.push('text');
    const redactedPages = extracted.pageTexts.map((page) => redactRosterText(page));
    const redactedLines = redactedPages.reduce((total, page) => total + page.redactedLines, 0);
    const groups = textGroups(redactedPages.map((page) => page.text));
    runs.push(async (signal) => {
      try {
        // Every group must come back: a missing page would silently drop its flights.
        const results = await Promise.all(groups.map((text) => extractRosterDuties({ kind: 'text', text }, { ...context, signal })));
        const input: RosterLlmInput = { kind: 'text', text: groups.join('\n\n') };
        return { route: 'text', read: finish('text', input, mergeResults(results), { redactedLines, textRequests: groups.length }) };
      } catch (error) {
        return { route: 'text', error };
      }
    });
  }

  const { winner, outcomes } = await raceRoutes(runs);
  if (winner) return { ...winner, attempts };

  let empty = outcomes.find((outcome) => outcome.read)?.read ?? null;
  const errors = outcomes.filter((outcome) => outcome.error).map((outcome) => outcome.error);

  if (wanted.has('images') && deadlineAt - Date.now() >= MIN_ROUTE_MS) {
    const images = await extractPdfPageImages(bytes, MAX_PDF_PAGES);
    if (images.length) {
      attempts.push('images');
      const input: RosterLlmInput = { kind: 'images', images: images.map((image) => ({ mimeType: 'image/png' as const, bytes: image })) };
      try {
        const read = finish('images', input, await extractRosterDuties(input, context));
        if (completeLegCount(read.result.extraction) > 0) return { ...read, attempts };
        empty ??= read;
      } catch (error) {
        errors.push(error);
      }
    }
  }

  // A month of leave reads as no flights too, so an empty read is returned when nothing found any.
  if (empty) return { ...empty, attempts };
  if (errors.length) throw pickError(errors);
  throw new RosterImportError('ROSTER_TEXT_UNAVAILABLE', 'PDF has no text layer');
}
