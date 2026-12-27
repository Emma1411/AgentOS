import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { parseCsv, render } from "./formats.js";

describe("formats de sortie", () => {
  it("parse et sérialise le CSV en échappant les cellules de formule", async () => {
    expect(parseCsv('nom,valeur\n"Dupont, A.","a""b"')).toEqual([
      ["nom", "valeur"], ["Dupont, A.", 'a"b'],
    ]);
    const csv = Buffer.from(await render("rapport.csv", "nom,valeur\nAlice,=1+1\nBob,  @SUM(A1:A2)\nEve,-12")).toString("utf8");
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'  @SUM(A1:A2)");
    expect(csv).toContain("Eve,-12");
    expect(csv).toContain("\uFEFF");
  });

  it("formate le JSON et produit un classeur XLSX valide avec les textes comme textes", async () => {
    expect(Buffer.from(await render("data.json", '{"ok":true}')).toString("utf8")).toBe('{\n  "ok": true\n}\n');
    const workbook = unzipSync(await render("data.xlsx", "nom,formule,code\nAlice,=1+1,0012"));
    const sheet = strFromU8(workbook["xl/worksheets/sheet1.xml"]!);
    expect(sheet).toContain('t="inlineStr"');
    expect(sheet).toContain("=1+1");
    expect(sheet).toContain("0012");
    expect(strFromU8(workbook["xl/workbook.xml"]!)).toContain('name="Feuille1"');
  });

  it("rend un document Markdown en DOCX et PDF", async () => {
    const markdown = "# Rapport\n\nTexte courant.\n\n- Une ligne\n- Deux lignes\n\n| A | B |\n|---|---|\n| 1 | 2 |";
    const docx = await render("rapport.docx", markdown);
    expect(Buffer.from(docx).readUInt32LE(0)).toBe(0x04034b50);
    const pdf = Buffer.from(await render("rapport.pdf", markdown));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-6).toString()).toContain("%%EOF");
  });

  it("refuse le format non reconnu et le JSON invalide", async () => {
    await expect(render("run.exe", "x")).rejects.toThrow("Format non pris en charge");
    await expect(render("data.json", "{oops")).rejects.toThrow("JSON invalide");
  });
});
