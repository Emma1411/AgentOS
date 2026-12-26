import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startApp } from "../server.js";

const directory = mkdtempSync(join(tmpdir(), "static-"));
const dashboardDir = join(directory, "ui");
mkdirSync(join(dashboardDir, "assets"), { recursive: true });
writeFileSync(join(dashboardDir, "index.html"), "<p>accueil</p>");
writeFileSync(join(dashboardDir, "assets", "app.js"), "ok");
writeFileSync(join(directory, "secret.txt"), "secret");
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("application complète", () => {
  it("sert l'interface et l'API sur la même adresse, sans sortir du dossier", async () => {
    const app = await startApp({
      dbPath: join(directory, "app.db"),
      dashboardDir,
      port: 0,
    });
    try {
      const page = await fetch(`${app.url}/missions`);
      expect(await page.text()).toBe("<p>accueil</p>");
      expect(page.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      );
      expect(
        (await fetch(`${app.url}/assets/app.js`)).headers.get("content-type"),
      ).toContain("javascript");
      expect((await fetch(`${app.url}/..%2fsecret.txt`)).status).toBe(404);
      expect((await fetch(`${app.url}/api/health`)).status).toBe(200);
      expect(
        (await fetch(`${app.url}/api/inconnu`)).headers.get("content-type"),
      ).toContain("json");
    } finally {
      await app.close();
    }
  });
});