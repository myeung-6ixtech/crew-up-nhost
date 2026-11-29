import type { Request, Response } from 'express';
import { badRequest, requireUser, unauthorized } from '../_lib/auth.js';
import { graphqlAsAdmin, graphqlAsUser } from '../_lib/graphql.js';
import { RosterImportError } from '../_lib/rosterErrors.js';
import { rosterLlmConfig } from '../_lib/rosterLlm.js';
import { localDate } from '../_lib/rosterPeriod.js';
import { IMAGE_MIME_TYPES, readRoster } from '../_lib/rosterReader.js';
import { PARSER_VERSION, layoversFromExtraction, tripsFromExtraction, type RosterExtraction } from '../_lib/rosterSchema.js';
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
/**
 * The app gives a whole read 60s, upload included, and the action times out at 90s. The function answers within this,
 * counted from the start of the request, so the app always gets an answer it can act on before it gives up.
 */
const READ_DEADLINE_MS = 50_000;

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

/**
 * Today in the crew member's zone (the device zone saved on the profile, else the base airport's), so a roster read
 * just after midnight in Singapore is not dated by yesterday's UTC date. UTC when neither is known.
 */
async function crewToday(userId: string): Promise<string> {
  const now = new Date();
  try {
    const { profiles } = await graphqlAsAdmin<{ profiles: { time_zone: string | null; base_airport_iata: string | null }[] }>(
      `query RosterProfileZone($userId: uuid!) {
        profiles(where: { user_id: { _eq: $userId } }, limit: 1) { time_zone base_airport_iata }
      }`,
      { userId },
    );
    const profile = profiles[0];
    if (profile?.time_zone) return localDate(now, profile.time_zone);
    if (profile?.base_airport_iata) {
      const { airports } = await graphqlAsAdmin<{ airports: { tz: string | null }[] }>(
        `query RosterAirportZone($code: String!) { airports(where: { iata: { _eq: $code } }, limit: 1) { tz } }`,
        { code: profile.base_airport_iata },
      );
      return localDate(now, airports[0]?.tz);
    }
  } catch (error) {
    log('warn', 'zone_lookup_failed', { reason: error instanceof Error ? error.message : 'unknown' });
  }
  return localDate(now, null);
}

/** Arrival city names from the airports table: the model no longer writes them (fewer tokens, faster replies). */
async function fillArrivalCities(extraction: RosterExtraction): Promise<void> {
  const codes = [...new Set(extraction.duties.map((duty) => duty.arrival_airport).filter((code): code is string => Boolean(code)))];
  if (!codes.length) return;
  try {
    const { airports } = await graphqlAsAdmin<{ airports: { iata: string; city: string | null }[] }>(
      `query RosterArrivalCities($codes: [String!]!) { airports(where: { iata: { _in: $codes } }) { iata city } }`,
      { codes },
    );
    const cities = new Map(airports.map((airport) => [airport.iata, airport.city]));
    for (const duty of extraction.duties) {
      if (!duty.arrival_city && duty.arrival_airport) duty.arrival_city = cities.get(duty.arrival_airport) ?? null;
    }
  } catch (error) {
    // Layovers fall back to the airport code.
    log('warn', 'city_lookup_failed', { reason: error instanceof Error ? error.message : 'unknown' });
  }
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

    const [bytes, today] = await Promise.all([downloadFileAsUser(file.id, authorization, MAX_FILE_BYTES), crewToday(userId)]);
    const { result, input, route, pages, redactedLines, attempts, textRequests, period, periodMoved, periodFlagged } = await readRoster(
      bytes,
      mimeType,
      { allowRawFiles: config.allowRawFiles, today, deadlineAt: startedAt + READ_DEADLINE_MS },
    );
    await fillArrivalCities(result.extraction);
    const entries = layoversFromExtraction(result.extraction);
    const { homeBase, trips, skippedDuties } = tripsFromExtraction(result.extraction);

    log('info', 'parsed', {
      parser: PARSER_VERSION,
      provider: config.provider,
      model: result.model,
      inputKind: input.kind,
      route,
      attempts,
      textRequests,
      today,
      period: period ? `${period.start}..${period.end} (${period.source})` : null,
      periodMoved,
      periodFlagged,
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
