import { extname } from "node:path";
import { strToU8, zipSync } from "fflate";

export const OUTPUT_TYPES = [".xlsx", ".docx", ".pdf", ".csv", ".json", ".txt", ".md"];
const MAX_ROWS = 10_000;

/** CSV vers lignes, avec guillemets. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { value += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else value += char;
    } else if (char === '"' && value === "") quoted = true;
    else if (char === ",") { rows.at(-1)!.push(value); value = ""; }
    else if (char === "\n") { rows.at(-1)!.push(value); rows.push([]); value = ""; }
    else if (char !== "\r") value += char;
  }
  rows.at(-1)!.push(value);
  return rows.filter((row) => row.length > 1 || row[0] !== "");
}

// XML 1.0 interdit la plupart des caractères de contrôle
const xml = (value: string) =>
  value.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const column = (index: number): string =>
  (index >= 26 ? column(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + (index % 26));

/** Les textes restent des textes : une cellule « =… » n'est jamais une formule. */
function worksheet(rows: string[][]): string {
  const body = rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => {
    const reference = `${column(c)}${r + 1}`;
    // un zéro initial (code, téléphone) ou un grand nombre doit rester du texte
    return /^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(value)
      ? `<c r="${reference}"><v>${value}</v></c>`
      : `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  }).join("")}</row>`).join("");
  return `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

/** Le contenu est du CSV ; « ## Feuille : Nom » commence une nouvelle feuille. */
function toExcel(content: string): Uint8Array {
  const parts = content.split(/^## Feuille\s*:\s*(.+)$/m);
  const sheets = parts.length === 1
    ? [{ name: "Feuille1", rows: parseCsv(content.trim()) }]
    : parts.slice(1).reduce<{ name: string; rows: string[][] }[]>((all, part, i, list) => i % 2 ? all : [
      ...all, { name: part.trim(), rows: parseCsv((list[i + 1] ?? "").trim()) },
    ], []);
  if (sheets.length > 20 || sheets.some((s) => s.rows.length > MAX_ROWS)) throw new Error("Classeur trop grand.");
  const names = sheets.map((s, i) => s.name.replace(/[\u005B\u005D:*?/\\]/g, " ").slice(0, 31).trim() || `Feuille${i + 1}`);
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new Error("Deux feuilles ont le même nom.");

  const OFFICE = "http://schemas.openxmlformats.org";
  const main = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const relation = (id: number, type: string, target: string) =>
    `<Relationship Id="rId${id}" Type="${OFFICE}/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const relationships = (items: string) => `<Relationships xmlns="${OFFICE}/package/2006/relationships">${items}</Relationships>`;
  const files: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="${OFFICE}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${main}.sheet.main+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${main}.worksheet+xml"/>`).join("")}</Types>`,
    "_rels/.rels": relationships(relation(1, "officeDocument", "xl/workbook.xml")),
    "xl/workbook.xml": `<workbook xmlns="${OFFICE}/spreadsheetml/2006/main" xmlns:r="${OFFICE}/officeDocument/2006/relationships"><sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships(names.map((_, i) => relation(i + 1, "worksheet", `worksheets/sheet${i + 1}.xml`)).join("")),
  };
  sheets.forEach((sheet, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = worksheet(sheet.rows); });
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, data]) => [name, strToU8(data)])));
}

type Block =
  | { kind: "title"; level: 1 | 2 | 3; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "table"; rows: string[][] };

/** Markdown simple : titres, listes, tableaux, paragraphes. */
function blocks(content: string): Block[] {
  const result: Block[] = [];
  for (const line of content.split(/\r?\n/)) {
    const title = line.match(/^(#{1,3})\s+(.*)/);
    if (title) result.push({ kind: "title", level: title[1].length as 1 | 2 | 3, text: title[2] });
    else if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().slice(1, -1).split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      const last = result.at(-1);
      if (last?.kind === "table") last.rows.push(cells);
      else result.push({ kind: "table", rows: [cells] });
    } else if (/^\s*[-*]\s+/.test(line)) result.push({ kind: "bullet", text: line.replace(/^\s*[-*]\s+/, "") });
    else if (line.trim()) result.push({ kind: "paragraph", text: line });
  }
  return result;
}

async function toWord(content: string): Promise<Uint8Array> {
  const { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, WidthType } = await import("docx");
  const levels = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 };
  const children = blocks(content).map((block) => {
    if (block.kind === "title") return new Paragraph({ text: block.text, heading: levels[block.level] });
    if (block.kind === "bullet") return new Paragraph({ text: block.text, bullet: { level: 0 } });
    if (block.kind === "paragraph") return new Paragraph(block.text);
    const width = Math.max(...block.rows.map((row) => row.length));
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: block.rows.map((row) => new TableRow({
        children: Array.from({ length: width }, (_, i) => new TableCell({ children: [new Paragraph(row[i] ?? "")] })),
      })),
    });
  });
  return Packer.toBuffer(new Document({ sections: [{ children }] }));
}

async function toPdf(content: string): Promise<Uint8Array> {
  const { default: PDFDocument } = await import("pdfkit");
  const document = new PDFDocument({ size: "A4", margin: 50 });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });
  // les polices intégrées ne couvrent que le latin : les autres caractères sont remplacés
  const latin = (text: string) => text.replace(/[\u202F\u2009]/g, " ").replace(/[^\n\x20-\x7E\u00A0-\u00FF’‘“”–—…•€œŒ]/g, "?");
  for (const block of blocks(content)) {
    if (block.kind === "title") {
      document.font("Helvetica-Bold").fontSize(20 - block.level * 2).text(latin(block.text)).moveDown(0.5);
      continue;
    }
    document.font("Helvetica").fontSize(11);
    if (block.kind === "bullet") document.text(latin(`• ${block.text}`), { indent: 10 });
    else if (block.kind === "paragraph") document.text(latin(block.text)).moveDown(0.5);
    else {
      for (const row of block.rows) document.text(latin(row.join("   |   ")));
      document.moveDown(0.5);
    }
  }
  document.end();
  return done;
}

export async function render(path: string, content: string): Promise<Uint8Array> {
  const type = extname(path).toLowerCase();
  if (!OUTPUT_TYPES.includes(type)) throw new Error("Format non pris en charge : xlsx, docx, pdf, csv, json, txt ou md.");
  if (type === ".xlsx") return toExcel(content);
  if (type === ".docx") return toWord(content);
  if (type === ".pdf") return toPdf(content);
  if (type === ".json") {
    try {
      return strToU8(`${JSON.stringify(JSON.parse(content), null, 2)}\n`);
    } catch {
      throw new Error("JSON invalide.");
    }
  }
  if (type !== ".csv") return strToU8(content);
  // un tableur exécuterait une cellule commençant par =, +, - ou @
  const safe = parseCsv(content).map((row) => row.map((value) => {
    const normalized = value.trimStart();
    const formula = /^[=+\-@]/.test(normalized) && !/^-?\d+(\.\d+)?$/.test(normalized);
    const cell = formula ? `'${value}` : value;
    return /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  }).join(",")).join("\n");
  return strToU8(`\uFEFF${safe}\n`);
}
