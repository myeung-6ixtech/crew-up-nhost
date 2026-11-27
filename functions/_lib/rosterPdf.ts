import { getDocumentProxy } from 'unpdf';
import { RosterImportError } from './rosterErrors.js';

type PositionedText = { str: string; x: number; y: number; width?: number };

/** Items within this many PDF units vertically are treated as one printed row. */
const ROW_TOLERANCE = 2;

/**
 * A horizontal gap at least this wide (PDF units, about two spaces at 10–11pt) is a column boundary. It is written as
 * CELL_SEPARATOR so the model can still tell which value sits in which column; joined with single spaces, a table
 * row loses its columns (date, duty, flight, from, to, times all run together).
 */
export const COLUMN_GAP = 6;
export const CELL_SEPARATOR = ' | ';

/** Without a width from the PDF, assume about this many units per character. */
const FALLBACK_CHAR_WIDTH = 5;

/** One printed row, left to right: " | " across a column gap, a space between words, nothing inside a split word. */
function joinRow(row: PositionedText[]): string {
  let line = '';
  let previousEnd: number | null = null;
  for (const item of row) {
    const text = item.str.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (previousEnd !== null) {
      const gap = item.x - previousEnd;
      line += gap >= COLUMN_GAP ? CELL_SEPARATOR : gap > 0.8 || /\s$/.test(item.str) ? ' ' : '';
    }
    line += text;
    const width = typeof item.width === 'number' && item.width > 0 ? item.width : text.length * FALLBACK_CHAR_WIDTH;
    previousEnd = item.x + width;
  }
  return line.trim();
}

/**
 * Rebuilds printed rows from positioned text so table rows stay on one line, with columns kept apart.
 * Redaction is line-based, so row boundaries matter.
 */
export function itemsToLines(items: PositionedText[]): string[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: PositionedText[][] = [];

  for (const item of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0].y - item.y) <= ROW_TOLERANCE) {
      row.push(item);
    } else {
      rows.push([item]);
    }
  }

  return rows.map((row) => joinRow([...row].sort((a, b) => a.x - b.x))).filter(Boolean);
}

export async function extractPdfText(
  bytes: Buffer,
  maxPages: number,
): Promise<{ text: string; pages: number }> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));

  if (pdf.numPages > maxPages) {
    throw new RosterImportError('ROSTER_FILE_TOO_LARGE', `PDF has ${pdf.numPages} pages`, 413);
  }

  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items: PositionedText[] = [];
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const width = 'width' in item && typeof item.width === 'number' ? item.width : undefined;
      items.push({ str: item.str, x: item.transform[4], y: item.transform[5], width });
    }
    pages.push(itemsToLines(items).join('\n'));
  }

  return { text: pages.join('\n\n'), pages: pdf.numPages };
}
