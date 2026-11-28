/**
 * The roster's own period ("Planning period 01DEC26 - 31DEC26", "Roster for December 2026"), read from the PDF text
 * on the server, and a check of the model's dates against it. The prompt asks the model to date duties inside the
 * period; this catches the reads where it still used today's month.
 *
 * Pure, so it is unit-tested (scripts/roster-extraction.test.mjs).
 */
import type { ExtractedDuty, RosterExtraction } from './rosterSchema.js';

export interface RosterPeriod {
  /** First day, YYYY-MM-DD. */
  start: string;
  /** Last day, YYYY-MM-DD. */
  end: string;
  /** How it was found: next to a period label, a bare date range, or a month heading. */
  source: 'label' | 'range' | 'heading';
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Below this confidence a leg is flagged for review in the app (kept in sync with rosterSchema LOW_CONFIDENCE). */
const REVIEW_CONFIDENCE = 0.79;
/**
 * A duty this close outside the period is a carry-in or carry-out day (a trip that started last month, a return
 * after the period ends). It is flagged for review, never moved.
 */
const CARRY_DAYS = 3;
/** Longest period accepted. Bid periods run a little over a month; anything longer is not a roster period. */
const MAX_PERIOD_DAYS = 62;

const MONTHS: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, SEPT: 9, OCT: 10, NOV: 11, DEC: 12,
  JANUARY: 1, FEBRUARY: 2, MARCH: 3, APRIL: 4, JUNE: 6, JULY: 7, AUGUST: 8, SEPTEMBER: 9, OCTOBER: 10,
  NOVEMBER: 11, DECEMBER: 12,
};
const FULL_MONTH = 'JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER';
const ANY_MONTH = `${FULL_MONTH}|SEPT|JAN|FEB|MAR|APR|JUN|JUL|AUG|SEP|OCT|NOV|DEC`;

/** "01DEC26", "1 Dec 2026", "01-DEC-2026", "1 December". A two-digit year must touch the month (01DEC26). */
const DAY_MONTH = `(\\d{1,2})[\\s\\-./]?(${ANY_MONTH})(?:[\\s\\-./,]*(20\\d{2})|(\\d{2}))?(?!\\d)`;
/** 2026-12-01 or 01/12/2026 (day first, as rosters outside the US print it). */
const ISO_DATE = '(20\\d{2})-(\\d{2})-(\\d{2})';
const DMY_DATE = '(\\d{1,2})[./](\\d{1,2})[./](20\\d{2})';
const RANGE_JOIN = '\\s*(?:-|–|—|~|to|until|thru|through)\\s*';

const LABEL =
  /\b(?:(?:planning|roster|rostering|bid|bidding|schedule|scheduling|duty|pairing|publication)\s*(?:period|month)|roster\s+(?:for|of)|period)\b/i;

type Ymd = { year: number; month: number; day: number };

function ymd(value: Ymd): string {
  return `${value.year}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`;
}

function utcDay(value: string): number {
  return Date.parse(`${value}T00:00:00Z`);
}

function validDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The year that puts this day closest to today, when the roster does not print one. */
function nearestYear(month: number, day: number, today: string): number {
  const base = Number(today.slice(0, 4));
  const target = utcDay(today);
  let best = base;
  let bestGap = Infinity;
  for (const year of [base - 1, base, base + 1]) {
    if (!validDate(year, month, day)) continue;
    const gap = Math.abs(Date.UTC(year, month - 1, day) - target);
    if (gap < bestGap) {
      best = year;
      bestGap = gap;
    }
  }
  return best;
}

/** A printed year far from today is a time read as a year ("03DEC 2030" is 20:30), so it is ignored. */
function plausibleYear(year: number | null, today: string): number | null {
  if (year === null) return null;
  return Math.abs(year - Number(today.slice(0, 4))) <= 1 ? year : null;
}

type DayMonth = { day: number; month: number; year: number | null };

function dayMonthMatches(text: string): DayMonth[] {
  const found: DayMonth[] = [];
  for (const match of text.matchAll(new RegExp(DAY_MONTH, 'gi'))) {
    const month = MONTHS[match[2].toUpperCase()];
    const year = match[3] ? Number(match[3]) : match[4] ? 2000 + Number(match[4]) : null;
    found.push({ day: Number(match[1]), month, year });
  }
  return found;
}

/** Completes the missing years of a range: the start nearest today, the end after the start. */
function resolveRange(first: DayMonth, second: DayMonth, today: string): { start: string; end: string } | null {
  const startYear = plausibleYear(first.year, today) ?? plausibleYear(second.year, today) ?? nearestYear(first.month, first.day, today);
  let endYear = plausibleYear(second.year, today) ?? startYear;
  if (!validDate(startYear, first.month, first.day)) return null;
  if (!validDate(endYear, second.month, second.day)) return null;
  if (Date.UTC(endYear, second.month - 1, second.day) < Date.UTC(startYear, first.month - 1, first.day)) endYear += 1;
  const start = ymd({ year: startYear, month: first.month, day: first.day });
  const end = ymd({ year: endYear, month: second.month, day: second.day });
  const days = (utcDay(end) - utcDay(start)) / DAY_MS + 1;
  return days >= 1 && days <= MAX_PERIOD_DAYS ? { start, end } : null;
}

function findRange(text: string, today: string): { start: string; end: string } | null {
  const named = new RegExp(`${DAY_MONTH}${RANGE_JOIN}${DAY_MONTH}`, 'i').exec(text);
  if (named) {
    const [first, second] = dayMonthMatches(named[0]);
    if (first && second) return resolveRange(first, second, today);
  }
  const iso = new RegExp(`${ISO_DATE}${RANGE_JOIN}${ISO_DATE}`).exec(text);
  if (iso) {
    return resolveRange(
      { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) },
      { year: Number(iso[4]), month: Number(iso[5]), day: Number(iso[6]) },
      today,
    );
  }
  const dmy = new RegExp(`${DMY_DATE}${RANGE_JOIN}${DMY_DATE}`).exec(text);
  if (dmy) {
    const first = { day: Number(dmy[1]), month: Number(dmy[2]), year: Number(dmy[3]) };
    const second = { day: Number(dmy[4]), month: Number(dmy[5]), year: Number(dmy[6]) };
    if (first.month > 12 || second.month > 12) return null;
    return resolveRange(first, second, today);
  }
  return null;
}

/** A whole calendar month, from "December 2026" or "DEC 2026" (or "December" with the year nearest today). */
function findMonth(text: string, today: string, fullNameOnly: boolean): { start: string; end: string } | null {
  const names = fullNameOnly ? FULL_MONTH : ANY_MONTH;
  const match = new RegExp(`\\b(${names})\\b[\\s,.\\-/]*(20\\d{2})?`, 'i').exec(text);
  if (!match) return null;
  const month = MONTHS[match[1].toUpperCase()];
  const year = plausibleYear(match[2] ? Number(match[2]) : null, today) ?? nearestYear(month, 15, today);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { start: ymd({ year, month, day: 1 }), end: ymd({ year, month, day: last }) };
}

/**
 * The period printed on a roster, or null. In order of trust: a range or month next to a period label (the label and
 * its value may sit on neighbouring rows), a bare range that spans about a month, a line that is only a month name.
 */
export function detectRosterPeriod(text: string, today: string): RosterPeriod | null {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);

  for (let index = 0; index < lines.length; index += 1) {
    if (!LABEL.test(lines[index])) continue;
    const line = lines[index];
    const label = LABEL.exec(line)!;
    const after = line.slice(label.index + label[0].length);
    // The value sits after the label, or on the next row when the label ends its row.
    const value = after.replace(/[^A-Z0-9]/gi, '').length >= 3 ? after : lines[index + 1] ?? '';
    const range = findRange(value, today);
    if (range) return { ...range, source: 'label' };
    const month = findMonth(value, today, false);
    if (month) return { ...month, source: 'label' };
  }

  for (const line of lines) {
    const range = findRange(line, today);
    if (!range) continue;
    const days = (utcDay(range.end) - utcDay(range.start)) / DAY_MS + 1;
    // A leg row can print "03DEC - 04DEC"; a roster period covers weeks, not a night.
    if (days >= 20) return { ...range, source: 'range' };
  }

  for (const line of lines) {
    if (new RegExp(`^[^A-Z0-9]*(${FULL_MONTH})(?:[\\s,.\\-/]+20\\d{2})?[^A-Z0-9]*$`, 'i').test(line)) {
      const month = findMonth(line, today, true);
      if (month) return { ...month, source: 'heading' };
    }
  }
  return null;
}

/** Today's date (YYYY-MM-DD) in an IANA zone, falling back to UTC for an unknown zone. */
export function localDate(now: Date, zone: string | null | undefined): string {
  try {
    if (zone) return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    // Unknown zone.
  }
  return now.toISOString().slice(0, 10);
}

function shiftIso(value: string | null, days: number): string | null {
  if (!value) return value;
  return new Date(Date.parse(value) + days * DAY_MS).toISOString();
}

/** The date inside the period with the same day number, nearest the model's date. */
function samedayInPeriod(date: string, period: RosterPeriod): string | null {
  const day = Number(date.slice(8, 10));
  const start = utcDay(period.start);
  const end = utcDay(period.end);
  let best: string | null = null;
  let bestGap = Infinity;
  const cursor = new Date(Date.UTC(Number(period.start.slice(0, 4)), Number(period.start.slice(5, 7)) - 1, 1));
  while (cursor.getTime() <= end) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    if (validDate(year, month, day)) {
      const candidate = Date.UTC(year, month - 1, day);
      const gap = Math.abs(candidate - utcDay(date));
      if (candidate >= start && candidate <= end && gap < bestGap) {
        best = ymd({ year, month, day });
        bestGap = gap;
      }
    }
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return best;
}

export interface PeriodCheck {
  extraction: RosterExtraction;
  /** Legs moved into the period (same day number, the model had the wrong month or year). */
  moved: number;
  /** Legs left where they were but flagged for review (carry-in/out days, or no same-day date in the period). */
  flagged: number;
}

/**
 * Checks each dated leg against the period. A leg well outside it, whose day number exists inside it, is moved there
 * whole (departure and arrival together) and flagged for review. A leg just outside is a carry day and only flagged.
 */
export function applyRosterPeriod(extraction: RosterExtraction, period: RosterPeriod | null): PeriodCheck {
  if (!period) return { extraction, moved: 0, flagged: 0 };
  const start = utcDay(period.start);
  const end = utcDay(period.end);
  let moved = 0;
  let flagged = 0;

  const duties = extraction.duties.map((duty): ExtractedDuty => {
    const date = duty.departure_local_date;
    if (!date || (duty.type !== 'flight' && duty.type !== 'deadhead')) return duty;
    const day = utcDay(date);
    if (!Number.isFinite(day) || (day >= start && day <= end)) return duty;

    const outsideBy = Math.min(Math.abs(day - start), Math.abs(day - end)) / DAY_MS;
    const target = outsideBy > CARRY_DAYS ? samedayInPeriod(date, period) : null;
    if (!target) {
      flagged += 1;
      return { ...duty, confidence: Math.min(duty.confidence, REVIEW_CONFIDENCE) };
    }
    const shift = Math.round((utcDay(target) - day) / DAY_MS);
    moved += 1;
    return {
      ...duty,
      scheduled_departure: shiftIso(duty.scheduled_departure, shift),
      scheduled_arrival: shiftIso(duty.scheduled_arrival, shift),
      departure_local_date: target,
      confidence: Math.min(duty.confidence, REVIEW_CONFIDENCE),
    };
  });

  const warnings = [...extraction.warnings];
  if (moved) warnings.push(`${moved} duties moved into the roster period ${period.start} to ${period.end}`);
  if (flagged) warnings.push(`${flagged} duties fall outside the roster period ${period.start} to ${period.end}`);
  return { extraction: { ...extraction, duties, warnings }, moved, flagged };
}
