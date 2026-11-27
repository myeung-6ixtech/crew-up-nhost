import type { Request, Response } from 'express';
import { badRequest, requireUser, unauthorized } from '../_lib/auth.js';
import { graphqlAsUser } from '../_lib/graphql.js';
import { RosterImportError } from '../_lib/rosterErrors.js';
import { extractRosterDuties, rosterLlmConfig, type RosterLlmInput } from '../_lib/rosterLlm.js';
import { extractPdfText } from '../_lib/rosterPdf.js';
import { redactRosterText } from '../_lib/rosterRedact.js';
import { PARSER_VERSION, layoversFromExtraction, tripsFromExtraction } from '../_lib/rosterSchema.js';
import { hasCurrentRosterConsent } from '../_lib/rosterConsent.js';
import { deleteFileAsAdmin, downloadFileAsUser } from '../_lib/storage.js';

interface ActionPayload {
  action: { name: string };
  input: { fileId: string };
  session_variables: Record<string, string>;
}

interface StorageFileRow {
  file: {
    id: string;
    bucketId: string;
    name: string;
    mimeType: string | null;
  } | null;
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PDF_PAGES = 20;
/** Below this, a PDF is treated as a scan with no usable text layer. */
const MIN_TEXT_CHARS = 200;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);

function log(level: 'info' | 'warn' | 'error', event: string, details: Record<string, unknown> = {}) {
  console[level](JSON.stringify({ scope: 'client/roster-parse', event, ...details }));
}

/**
 * Hasura surfaces `message` and `extensions` from a non-2xx action response as the GraphQL error. `retryable` and
 * `retryAfterSeconds` drive the app's retry loop; the app never shows the message or a status to the user. The
 * provider's own wording stays in the function log: the client only gets the code.
 */
function rosterError(res: Response, error: RosterImportError) {
  return res.status(error.statusCode).json({
    message: error.code,
    extensions: { code: error.code, retryable: error.retryable, retryAfterSeconds: error.retryAfterSeconds },
  });
}

/** Sent by the app on every attempt of one read, and forwarded by the action (forward_client_headers). */
function readContext(req: Request) {
  const header = (name: string) => {
    const value = req.headers[name];
    return typeof value === 'string' ? value.slice(0, 64) : null;
  };
  const number = (name: string) => {
    const value = Number(header(name));
    return header(name) !== null && Number.isFinite(value) ? value : null;
  };
  return {
    requestId: header('x-crewup-read-id'),
    attempt: number('x-crewup-read-attempt'),
    /** Time since the read started on the phone, so the last attempt's log shows the read's total time. */
    readElapsedMs: number('x-crewup-read-elapsed-ms'),
  };
}

async function modelInput(
  bytes: Buffer,
  mimeType: string,
  allowRawFiles: boolean,
): Promise<{ input: RosterLlmInput; pages: number | null; redactedLines: number }> {
  if (mimeType === 'application/pdf') {
    let extracted: { text: string; pages: number };
    try {
      extracted = await extractPdfText(bytes, MAX_PDF_PAGES);
    } catch (error) {
      if (error instanceof RosterImportError) throw error;
      throw new RosterImportError('ROSTER_PARSE_INVALID', 'PDF could not be opened');
    }

    if (extracted.text.replace(/\s/g, '').length >= MIN_TEXT_CHARS) {
      const { text, redactedLines } = redactRosterText(extracted.text);
      return { input: { kind: 'text', text }, pages: extracted.pages, redactedLines };
    }
    if (allowRawFiles) {
      return { input: { kind: 'file', mimeType, bytes }, pages: extracted.pages, redactedLines: 0 };
    }
    throw new RosterImportError('ROSTER_TEXT_UNAVAILABLE', 'PDF has no text layer');
  }

  if (IMAGE_MIME_TYPES.has(mimeType)) {
    return { input: { kind: 'file', mimeType, bytes }, pages: null, redactedLines: 0 };
  }

  throw new RosterImportError('ROSTER_FILE_UNSUPPORTED', `Unsupported type ${mimeType}`, 415);
}

/** Roster files are deleted as soon as a parse attempt ends (launch-strat Open Item 4); only confirmed trips are kept. */
async function deleteRosterFile(fileId: string) {
  try {
    await deleteFileAsAdmin(fileId);
  } catch (error) {
    // The daily purge sweeps any roster file this misses.
    log('error', 'file_delete_failed', { reason: error instanceof Error ? error.message : 'unknown' });
  }
}

export default async function rosterParse(req: Request, res: Response) {
  const startedAt = Date.now();
  const { requestId, attempt, readElapsedMs } = readContext(req);
  let rosterFileId: string | null = null;
  try {
    const { authorization, userId } = requireUser(req);
    const payload = req.body as ActionPayload;
    const fileId = payload?.input?.fileId;

    if (!fileId) {
      return badRequest(res, 'fileId is required');
    }

    const data = await graphqlAsUser<StorageFileRow>(
      `
        query GetFile($id: uuid!) {
          file(id: $id) {
            id
            bucketId
            name
            mimeType
          }
        }
      `,
      authorization,
      { id: fileId },
    );

    const file = data.file;
    if (!file) {
      return res.status(404).json({ message: 'File not found or not accessible' });
    }

    if (file.bucketId !== 'rosters') {
      return badRequest(res, 'File must be uploaded to the rosters bucket');
    }
    rosterFileId = file.id;

    if (!(await hasCurrentRosterConsent(userId))) {
      throw new RosterImportError('ROSTER_CONSENT_REQUIRED', 'No roster AI consent for the current provider', 403);
    }

    const config = rosterLlmConfig();
    if (!config.enabled) {
      throw new RosterImportError('ROSTER_PARSER_UNAVAILABLE', 'Roster LLM is not configured', 422);
    }

    const mimeType = (file.mimeType ?? '').toLowerCase().replace('image/jpg', 'image/jpeg');
    if (mimeType !== 'application/pdf' && !IMAGE_MIME_TYPES.has(mimeType)) {
      throw new RosterImportError('ROSTER_FILE_UNSUPPORTED', `Unsupported type ${mimeType}`, 415);
    }

    const bytes = await downloadFileAsUser(file.id, authorization, MAX_FILE_BYTES);
    const { input, pages, redactedLines } = await modelInput(bytes, mimeType, config.allowRawFiles);
    const result = await extractRosterDuties(input);
    const entries = layoversFromExtraction(result.extraction);
    const { homeBase, trips, skippedDuties } = tripsFromExtraction(result.extraction);

    log('info', 'parsed', {
      parser: PARSER_VERSION,
      provider: config.provider,
      model: result.model,
      inputKind: input.kind,
      pages,
      redactedLines,
      duties: result.extraction.duties.length,
      layovers: entries.length,
      trips: trips.length,
      warnings: result.extraction.warnings.length,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: Date.now() - startedAt,
      requestId,
      attempt,
      readElapsedMs,
    });

    return res.status(200).json({ sourceFileId: file.id, entries, homeBase, trips, skippedDuties });
  } catch (error) {
    if (error instanceof RosterImportError) {
      log('warn', 'parse_failed', {
        code: error.code,
        reason: error.message,
        providerStatus: error.providerStatus,
        providerName: error.providerName,
        model: error.model,
        retryable: error.retryable,
        retryAfterSeconds: error.retryAfterSeconds,
        latencyMs: Date.now() - startedAt,
        requestId,
        attempt,
        readElapsedMs,
      });
      return rosterError(res, error);
    }
    if (error instanceof Error && (error.message.includes('Authorization') || error.message === 'Invalid token')) {
      return unauthorized(res);
    }

    log('error', 'parse_error', { reason: error instanceof Error ? error.message : 'unknown' });
    return res.status(500).json({ message: 'Failed to parse roster' });
  } finally {
    if (rosterFileId) await deleteRosterFile(rosterFileId);
  }
}
