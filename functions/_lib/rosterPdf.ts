import { deflateSync } from 'node:zlib';
import { createIsomorphicCanvasFactory, extractImages, getDocumentProxy, renderPageAsImage } from 'unpdf';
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

/** Longest edge of a page image sent to the model. Keeps a scan readable without a huge request. */
const MAX_PAGE_EDGE = 1200;
/** First pages only. A month of roster rarely needs more, and each image is a full model input. */
const MAX_PAGE_IMAGES = 8;
const MAX_PAGE_IMAGE_BYTES = 4 * 1024 * 1024;
/** Smaller than this, an embedded picture is a logo or icon, not the roster page. */
const MIN_EMBEDDED_EDGE = 400;

/**
 * Page images for a PDF the text layer could not carry. Renders each page, and if that cannot run, pulls out an
 * embedded scan instead. An empty list means neither method found a picture.
 */
export async function extractPdfPageImages(bytes: Buffer, maxPages: number): Promise<Buffer[]> {
  const rendered = await renderPdfPages(bytes, maxPages);
  if (rendered.length) return rendered;
  return embeddedPdfImages(bytes, maxPages);
}

async function renderPdfPages(bytes: Buffer, maxPages: number): Promise<Buffer[]> {
  try {
    const canvasImport = () => import('@napi-rs/canvas');
    const CanvasFactory = await createIsomorphicCanvasFactory(canvasImport);
    const pdf = await getDocumentProxy(new Uint8Array(bytes), { CanvasFactory });
    try {
      const count = Math.min(pdf.numPages, maxPages, MAX_PAGE_IMAGES);
      const images: Buffer[] = [];
      let total = 0;
      for (let page = 1; page <= count; page += 1) {
        let image: Buffer;
        try {
          image = Buffer.from(await renderPageAsImage(pdf, page, { canvasImport, width: MAX_PAGE_EDGE }));
        } catch {
          break;
        }
        if (!image.length) continue;
        if (total + image.length > MAX_PAGE_IMAGE_BYTES) break;
        total += image.length;
        images.push(image);
      }
      return images;
    } finally {
      await releasePdf(pdf);
    }
  } catch {
    return [];
  }
}

async function embeddedPdfImages(bytes: Buffer, maxPages: number): Promise<Buffer[]> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const count = Math.min(pdf.numPages, maxPages, MAX_PAGE_IMAGES);
      const images: Buffer[] = [];
      let total = 0;
      for (let page = 1; page <= count; page += 1) {
        const found = await extractImages(pdf, page);
        const scan = found
          .filter((image) => Math.max(image.width, image.height) >= MIN_EMBEDDED_EDGE)
          .sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (!scan) continue;
        const image = encodeRgbaPng(downscaleRgba(toRgba(scan.data, scan.width, scan.height, scan.channels), MAX_PAGE_EDGE));
        if (total + image.length > MAX_PAGE_IMAGE_BYTES) break;
        total += image.length;
        images.push(image);
      }
      return images;
    } finally {
      await releasePdf(pdf);
    }
  } catch {
    return [];
  }
}

/** The proxy from unpdf does not always expose destroy. Releasing it must not discard a rendered page. */
async function releasePdf(pdf: { cleanup?: () => Promise<void> | void; loadingTask?: { destroy?: () => Promise<void> | void } }) {
  try {
    await pdf.cleanup?.();
    await pdf.loadingTask?.destroy?.();
  } catch {
    // The images are already encoded.
  }
}

function toRgba(data: Uint8ClampedArray | Uint8Array, width: number, height: number, channels: number): RgbaImage {
  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  for (let index = 0; index < pixels; index += 1) {
    const target = index * 4;
    if (channels === 1) {
      const gray = data[index];
      rgba[target] = gray;
      rgba[target + 1] = gray;
      rgba[target + 2] = gray;
      rgba[target + 3] = 255;
    } else if (channels === 3) {
      const source = index * 3;
      rgba[target] = data[source];
      rgba[target + 1] = data[source + 1];
      rgba[target + 2] = data[source + 2];
      rgba[target + 3] = 255;
    } else {
      rgba.set(data.subarray(index * 4, index * 4 + 4), target);
    }
  }
  return { data: rgba, width, height };
}

type RgbaImage = { data: Uint8Array; width: number; height: number };

function downscaleRgba(image: RgbaImage, maxEdge: number): RgbaImage {
  const edge = Math.max(image.width, image.height);
  if (edge <= maxEdge) return image;
  const width = Math.max(1, Math.round((image.width * maxEdge) / edge));
  const height = Math.max(1, Math.round((image.height * maxEdge) / edge));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor((y * image.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor((x * image.width) / width));
      const source = (sourceY * image.width + sourceX) * 4;
      data.set(image.data.subarray(source, source + 4), (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

/** RGBA pixels to a PNG. Used when a page render is unavailable and the scan has to be encoded here. */
export function encodeRgbaPng(image: RgbaImage): Buffer {
  const stride = image.width * 4;
  const raw = Buffer.alloc(image.height * (1 + stride));
  for (let y = 0; y < image.height; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    raw.set(image.data.subarray(y * stride, y * stride + stride), row + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const name = Buffer.from(type);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(pngCrc(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function pngCrc(data: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc ^= data[index];
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (~crc) >>> 0;
}
