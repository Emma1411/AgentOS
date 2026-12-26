import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, describe, expect, it } from "vitest";
import { toolCatalog } from "../extensions/tools.js";
import { htmlToPlainText, readDocument } from "./documents.js";

const directory = mkdtempSync(join(tmpdir(), "documents-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const write = (name: string, content: string | Uint8Array) => {
  writeFileSync(join(directory, name), content);
  return join(directory, name);
};
const zip = (files: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])));

const OFFICE = "http://schemas.openxmlformats.org";
const types = `<Types xmlns="${OFFICE}/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
const rels = (type: string, target: string) =>
  `<Relationships xmlns="${OFFICE}/package/2006/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`;

const excel = zip({
  "[Content_Types].xml": types,
  "xl/workbook.xml": `<workbook xmlns="${OFFICE}/spreadsheetml/2006/main" xmlns:r="${OFFICE}/officeDocument/2006/relationships"><sheets><sheet name="Prix" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": rels("worksheet", "worksheets/sheet1.xml"),
  "xl/worksheets/sheet1.xml": `<worksheet xmlns="${OFFICE}/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Acme, Inc</t></is></c><c r="B1"><v>12</v></c></row></sheetData></worksheet>`,
});
const word = zip({
  "[Content_Types].xml": types,
  "_rels/.rels": rels("officeDocument", "word/document.xml"),
  "word/document.xml": `<w:document xmlns:w="${OFFICE}/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Contrat</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>40</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
});

function pdf(text: string): string {
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const at = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${body}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

describe("lecture de documents", () => {
  it("conserve le texte qui ressemble à du HTML", () => {
    expect(htmlToPlainText("<p>a &lt; b &gt; c</p><p>&amp;lt;x&gt;</p>")).toBe("a < b > c\n&lt;x>");
  });

  it("extrait les données d'Excel, Word et PDF", async () => {
    await expect(readDocument(write("a.xlsx", excel))).resolves.toContain('## Feuille : Prix\n"Acme, Inc",12');
    await expect(readDocument(write("a.xlsx", excel), { sheet: "Autre" })).rejects.toThrow("Prix");
    await expect(readDocument(write("a.docx", word))).resolves.toContain("Total | 40");
    await expect(readDocument(write("a.pdf", pdf("Facture 99")))).resolves.toContain("Facture 99");
  });

  it("lit CSV et JSON et découpe les longs documents", async () => {
    await expect(readDocument(write("a.csv", "\uFEFFa,b\n1,2"))).resolves.toContain("a,b\n1,2");
    await expect(readDocument(write("a.json", '{"a":1}'))).resolves.toContain('"a": 1');
    const long = write("a.txt", "x".repeat(9_000));
    await expect(readDocument(long)).resolves.toContain("offset=8000");
    await expect(readDocument(long, { offset: 8_000 })).resolves.toContain("8000 à 9000 sur 9000");
  });

  it("refuse les formats inconnus et les archives piégées", async () => {
    await expect(readDocument(write("a.exe", "x"))).rejects.toThrow("Format");
    const bomb = zipSync({ "gros.xml": new Uint8Array(51_000_000) });
    await expect(readDocument(write("bombe.docx", bomb))).rejects.toThrow("décompressé");
  }, 30_000);

  it("reste dans le dossier partagé et explique les erreurs à l'agent", async () => {
    write("a.csv", "a,b\n1,2");
    const tool = toolCatalog({ filesDir: directory }).find((t) => t.name === "read_document")!;
    const run = (path: string) => tool.func({ path }) as unknown as Promise<string>;
    await expect(run("a.csv")).resolves.toContain("a,b");
    await expect(run("../x.pdf")).resolves.toContain("error");
    await expect(run("absent.pdf")).resolves.toContain("Document introuvable ou illisible.");
    await expect(tool.func({ path: "a.csv", offset: "-1" })).resolves.toContain("offset invalide");
    await expect(readDocument(write("malformed.json", "{"))).rejects.toThrow("JSON invalide");
  });
});