/**
 * Strips personal data from roster text before it leaves CrewUp. Rosters are
 * schedules, so anything that identifies a person is noise to the extractor.
 * Rules are deliberately conservative: a false positive removes one line, a
 * false negative sends someone's name to a third party.
 *
 * Two kinds of label:
 * - People (name, staff no, captain, purser, crew codes, contact details): the whole line goes, always.
 * - Places (hotel, accommodation, address): on a flight or layover row only that cell (or the text after the label)
 *   goes, so the row's flight, city and times survive. On any other line the whole line goes, as before.
 */

/** Words that identify a person. Any line containing one is removed whole. */
const PERSON_LABEL =
  /\b(name|employee|staff\s*(no|number|id)|emp\s*(no|id)|crew\s*(id|no|list)|personnel|pers\s*no|phone|mobile|tel|email|passport|licen[cs]e|captain|first\s*officer|purser|cabin\s*manager)\b/i;

/** Words that name a place to stay. */
const PLACE_LABEL = /\b(hotel|accommodation|address)\b/i;

/** Crew-list rows such as "CP: TAN J" or "FO - LEE K". Requires the separator so duty codes stay. */
const CREW_ROLE = /\b(CP|CPT|FO|SO|CM|PS|FA|CA|CC)\s*[:\-]\s*[A-Z]/;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** International or long local phone numbers; 4-digit times and flight numbers are untouched. */
const PHONE = /(?:\+|\b00)\d[\d\s().-]{7,}\d/g;

/** Column separator written by rosterPdf (kept in sync with CELL_SEPARATOR). */
const CELL_SEPARATOR = ' | ';

const TIME = /\b([01]\d|2[0-3]):?[0-5]\d\b/;
const FLIGHT = /\b(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])\s?\d{1,4}[A-Z]?\b/;
const AIRPORT = /\b[A-Z]{3}\b/;

/** A duty row: a time plus a flight number or an airport code. Only these keep their non-hotel cells. */
export function isDutyRow(line: string): boolean {
  return TIME.test(line) && (FLIGHT.test(line) || AIRPORT.test(line));
}

/** Removes the place from each cell that names one: the label and everything after it in that cell. */
function redactPlaceCells(line: string): string {
  return line
    .split(CELL_SEPARATOR)
    .map((cell) => {
      const match = PLACE_LABEL.exec(cell);
      if (!match) return cell;
      const kept = cell.slice(0, match.index).trimEnd();
      return kept ? `${kept} [redacted]` : '[redacted]';
    })
    .join(CELL_SEPARATOR);
}

export function redactRosterText(text: string): { text: string; redactedLines: number } {
  let redactedLines = 0;

  const lines = text.split('\n').map((line) => {
    if (PERSON_LABEL.test(line) || CREW_ROLE.test(line)) {
      redactedLines += 1;
      return '[redacted]';
    }
    if (PLACE_LABEL.test(line)) {
      redactedLines += 1;
      return isDutyRow(line) ? redactPlaceCells(line) : '[redacted]';
    }
    return line;
  });

  const redacted = lines.join('\n').replace(EMAIL, '[redacted]').replace(PHONE, '[redacted]');
  return { text: redacted, redactedLines };
}
