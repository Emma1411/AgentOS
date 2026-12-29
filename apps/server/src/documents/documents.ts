import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { unzipSync } from "fflate";

const MAX_DOCUMENT_BYTES = 10_000_000;
const MAX_UNZIPPED_BYTES = 50_000_000;
const MAX_PDF_PAGES = 300;
const PAGE_CHARS = 8_000;
const TIMEOUT_MS = 30_000;

/** Vérifie et lit le même fichier ouvert, avec une taille bornée. */
export async function readBytes(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Fichier invalide.");
    if (info.size > limit) throw new Error("Fichier trop volumineux.");
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > info.size) throw new Error("Le fichier a changé pendant la lecture.");
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

/** Contrôle la taille décompressée annoncée dans l'archive. */
function checkArchive(buffer: Buffer): void {
  let total = 0;
  unzipSync(buffer, {
    filter: (file) => {
      total += file.originalSize;
      return false;
    },
  });
  if (total > MAX_UNZIPPED_BYTES) throw new Error("Document trop volumineux une fois décompressé.");
}

const cell = (value: unknown): string => {
  const text = value instanceof Date ? value.toISOString() : value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

async function fromExcel(buffer: Buffer, sheet?: string): Promise<string> {
  checkArchive(buffer);
  const { default: readWorkbook } = await import("read-excel-file/node");
  const sheets = await readWorkbook(buffer);
  const selected = sheet ? sheets.filter((s) => s.sheet === sheet) : sheets;
  if (!selected.length) throw new Error(`Feuille introuvable. Feuilles : ${sheets.map((s) => s.sheet).join(", ")}`);
  return selected.map((s) => `## Feuille : ${s.sheet}\n${s.data.map((row) => row.map(cell).join(",")).join("\n")}`).join("\n\n");
}

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

/**
 * Convertit le HTML de mammoth en texte brut, en un seul passage : les balises sont
 * séparées du texte au lieu d'être supprimées, et les entités ne sont décodées qu'une fois.
 */
export function htmlToPlainText(html: string): string {
  let text = "";
  for (const token of html.split(/(<[^<>]*>)/)) {
    if (!token.startsWith("<")) {
      text += token.replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => ENTITIES[entity]);
    } else if (/^<\/t[dh]>$/.test(token)) {
      // le paragraphe d'une cellule ne doit pas couper la ligne du tableau
      text = `${text.replace(/\n$/, "")} | `;
    } else if (/^<\/(p|tr|h[1-6]|li)>$/.test(token)) {
      text += "\n";
    }
  }
  return text.trim();
}

async function fromWord(buffer: Buffer): Promise<string> {
  checkArchive(buffer);
  const { default: mammoth } = await import("mammoth");
  const { value } = await mammoth.convertToHtml({ buffer }, { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) });
  return htmlToPlainText(value);
}

async function fromPdf(buffer: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const document = await getDocumentProxy(new Uint8Array(buffer));
  try {
    if (document.numPages > MAX_PDF_PAGES) throw new Error(`PDF trop long (maximum ${MAX_PDF_PAGES} pages).`);
    const { text } = await extractText(document, { mergePages: false });
    if (!text.some((page) => page.trim())) throw new Error("Aucun texte : ce PDF est probablement une image scannée.");
    return text.map((page, index) => `## Page ${index + 1}\n${page}`).join("\n\n");
  } finally {
    await document.loadingTask.destroy();
  }
}

async function extract(path: string, sheet?: string): Promise<string> {
  const type = extname(path).toLowerCase();
  if (![".xlsx", ".docx", ".pdf", ".csv", ".json", ".txt", ".md"].includes(type)) {
    throw new Error("Format non pris en charge : xlsx, docx, pdf, csv, json, txt ou md.");
  }
  const buffer = await readBytes(path, MAX_DOCUMENT_BYTES);
  if (type === ".xlsx") return fromExcel(buffer, sheet);
  if (type === ".docx") return fromWord(buffer);
  if (type === ".pdf") return fromPdf(buffer);
  const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (type !== ".json") return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 1);
  } catch {
    throw new Error("JSON invalide.");
  }
}

/** Extrait le document complet avec la même limite de temps que l'outil de lecture. */
export async function extractDocument(path: string, sheet?: string): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Lecture trop longue.")), TIMEOUT_MS);
  });
  try {
    return await Promise.race([extract(path, sheet), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Renvoie un extrait et indique comment obtenir la suite. */
export async function readDocument(path: string, options: { offset?: number; sheet?: string } = {}): Promise<string> {
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset invalide.");
  const text = await extractDocument(path, options.sheet);
  const end = Math.min(offset + PAGE_CHARS, text.length);
  const more = end < text.length ? ` Pour la suite : offset=${end}.` : "";
  return `[Caractères ${offset} à ${end} sur ${text.length}.${more}]\n${text.slice(offset, end)}`;
}