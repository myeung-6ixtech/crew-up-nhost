/**
 * Roster accuracy eval: runs each roster in a folder through each input route and scores the flights it finds
 * against an answer file. Real model calls through OpenRouter, so it costs a little and needs your key.
 *
 *   set -a; source .secrets; set +a          # OPENROUTER_API_KEY and ROSTER_LLM_MODELS
 *   npm run eval:roster -- roster-samples    # a folder of rosters plus expected.json
 *   npm run eval:roster -- roster-samples --json results.json
 *
 * expected.json (see scripts/roster-eval.example.json):
 *   { "files": { "dec-roster.pdf": { "today": "2026-11-20",
 *       "legs": [ { "flight": "SQ322", "date": "2026-12-03", "from": "SIN", "to": "LHR" } ] } } }
 * `date` is the departure date as printed (local). `today` is the date to read the roster on (defaults to now), so a
 * December roster can be tested "in November". Files without an entry are read and listed, not scored.
 *
 * Rosters hold personal data: keep the folder out of git (roster-samples/ is ignored).
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const { readRoster } = await import('../functions/_lib/rosterReader.ts');

const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.heic': 'image/heic' };

const args = process.argv.slice(2);
const folder = args.find((arg) => !arg.startsWith('--'));
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
if (!folder) {
  console.error('Usage: npm run eval:roster -- <folder> [--json results.json]');
  process.exit(1);
}
if (!process.env.OPENROUTER_API_KEY || !process.env.ROSTER_LLM_MODELS) {
  console.error('Set OPENROUTER_API_KEY and ROSTER_LLM_MODELS first (set -a; source .secrets; set +a).');
  process.exit(1);
}
process.env.ROSTER_LLM_PROVIDER ||= 'openrouter';

let expected = {};
try {
  expected = JSON.parse(await readFile(join(folder, 'expected.json'), 'utf8')).files ?? {};
} catch {
  console.warn('No expected.json: results are listed, not scored.');
}

const key = (leg) => `${leg.flight}|${leg.from}|${leg.to}`;

/** Recall and date accuracy over the expected legs; extras are found legs that match none. */
function score(found, wanted) {
  const pool = [...found];
  let matched = 0;
  let datesRight = 0;
  for (const want of wanted) {
    const exact = pool.findIndex((leg) => key(leg) === key(want) && leg.date === want.date);
    const loose = exact >= 0 ? exact : pool.findIndex((leg) => key(leg) === key(want));
    if (loose < 0) continue;
    matched += 1;
    if (exact >= 0) datesRight += 1;
    pool.splice(loose, 1);
  }
  return { matched, datesRight, extra: pool.length };
}

const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : '–');

const rows = [];
const details = [];
const files = (await readdir(folder)).filter((name) => MIME[extname(name).toLowerCase()]).sort();
for (const name of files) {
  const mimeType = MIME[extname(name).toLowerCase()];
  const bytes = await readFile(join(folder, name));
  const answer = expected[name];
  const today = answer?.today ?? new Date().toISOString().slice(0, 10);
  const routes = mimeType === 'application/pdf' ? ['file', 'text', 'images'] : ['file'];

  for (const route of routes) {
    const startedAt = Date.now();
    try {
      const read = await readRoster(bytes, mimeType, { allowRawFiles: true, today, routes: [route], deadlineAt: Date.now() + 85_000 });
      const found = read.result.extraction.duties
        .filter((duty) => (duty.type === 'flight' || duty.type === 'deadhead') && duty.flight_number)
        .map((duty) => ({ flight: duty.flight_number, date: duty.departure_local_date, from: duty.departure_airport, to: duty.arrival_airport }));
      const wanted = answer?.legs ?? [];
      const { matched, datesRight, extra } = score(found, wanted);
      rows.push({
        file: name,
        route,
        model: read.result.model,
        found: found.length,
        expected: answer ? wanted.length : '–',
        recall: answer ? percent(matched, wanted.length) : '–',
        'dates right': answer ? percent(datesRight, matched) : '–',
        extra: answer ? extra : '–',
        period: read.period ? `${read.period.start}..${read.period.end}` : '–',
        moved: read.periodMoved,
        seconds: ((Date.now() - startedAt) / 1000).toFixed(1),
        tokens: `${read.result.inputTokens ?? '?'}/${read.result.outputTokens ?? '?'}`,
      });
      details.push({ file: name, route, today, period: read.period, found, warnings: read.result.extraction.warnings });
    } catch (error) {
      const skipped = error?.code === 'ROSTER_TEXT_UNAVAILABLE';
      rows.push({ file: name, route, model: '–', found: skipped ? 'n/a' : 'ERROR', expected: answer?.legs?.length ?? '–', recall: skipped ? 'n/a' : (error?.code ?? String(error)) });
      details.push({ file: name, route, today, error: error?.code ?? String(error), reason: error?.message });
    }
  }
}

console.table(rows);
if (jsonOut) {
  await writeFile(jsonOut, JSON.stringify({ rows, details }, null, 2));
  console.log(`Details written to ${jsonOut}`);
}
