import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { toolCatalog } from "./tools.js";

const directory = mkdtempSync(join(tmpdir(), "read-file-"));
writeFileSync(join(directory, "note.txt"), "ok");
writeFileSync(join(directory, "gros.txt"), "a".repeat(200_001));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("read_file", () => {
  it("lit un fichier et refuse un fichier trop gros ou un dossier", async () => {
    const read = toolCatalog({ filesDir: directory }).find((tool) => tool.name === "read_file")!;
    const run = (path: string) => read.func({ path }) as unknown as Promise<string>;
    await expect(run("note.txt")).resolves.toBe("ok");
    await expect(run("gros.txt")).rejects.toThrow("volumineux");
    await expect(run(".")).rejects.toThrow();
  });
});
