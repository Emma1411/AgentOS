import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { MissionError, type MissionService } from "../missions/missions.js";
import { handleFiles, listOutputFiles, writeOutput } from "./output.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agent-output-"));
  roots.push(root);
  return root;
}

describe("sortie de fichiers", () => {
  it("crée sans écraser, remplace seulement explicitement et liste les livrables", async () => {
    const root = await tempRoot();
    const first = await writeOutput(root, "workspace-1", "mission-1", "rapports/resultat.txt", "premier");
    expect(first).toMatchObject({ path: "rapports/resultat.txt", size: 7 });
    await expect(writeOutput(root, "workspace-1", "mission-1", "rapports/resultat.txt", "autre"))
      .rejects.toThrow("existe déjà");
    await expect(writeOutput(root, "workspace-1", "mission-1", "rapports/resultat.txt", "remplacé", true))
      .resolves.toMatchObject({ path: "rapports/resultat.txt", size: 9 });
    expect(await readFile(join(root, "workspace-1", "mission-1", "rapports", "resultat.txt"), "utf8")).toBe("remplacé");
    expect(await listOutputFiles(root, "workspace-1", "mission-1")).toEqual([{ path: "rapports/resultat.txt", size: 9 }]);
  });

  it("rejette traversal, chemins Windows et formats inconnus", async () => {
    const root = await tempRoot();
    for (const path of ["../secret.txt", "C:/secret.txt", "dossier\\fichier.txt", ".cache.txt", "CON.txt", "bad.exe"]) {
      await expect(writeOutput(root, "workspace-1", "mission-1", path, "x")).rejects.toThrow();
    }
    await expect(writeOutput(root, "../workspace", "mission-1", "ok.txt", "x")).rejects.toThrow("Identifiant invalide");
  });

  it("refuse les liens symboliques dans le dossier de mission", async () => {
    const root = await tempRoot();
    const external = await tempRoot();
    await mkdir(join(root, "workspace-1", "mission-1"), { recursive: true });
    try {
      await symlink(external, join(root, "workspace-1", "mission-1", "link"), "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    await expect(writeOutput(root, "workspace-1", "mission-1", "link/escape.txt", "x"))
      .rejects.toThrow("Dossier de sortie invalide");
  });

  it("liste puis télécharge un fichier uniquement pour une mission existante", async () => {
    const root = await tempRoot();
    await writeOutput(root, "workspace-1", "mission-1", "note.txt", "livrable");
    const service = { get: (workspaceId: string, missionId: string) => {
      if (workspaceId !== "workspace-1" || missionId !== "mission-1") throw new MissionError(404, "Mission introuvable.");
      return {};
    } } as unknown as MissionService;
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const handled = await handleFiles(request, response as unknown as ServerResponse, url, root, service, {
        send: (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
      });
      if (!handled) response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Adresse serveur indisponible");
    const origin = `http://127.0.0.1:${address.port}/api/workspaces/workspace-1/missions/mission-1/files`;
    try {
      const listing = await fetch(origin);
      expect(listing.status).toBe(200);
      expect(await listing.json()).toEqual([{ path: "note.txt", size: 8 }]);
      const download = await fetch(`${origin}/download?path=note.txt`);
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("livrable");
      expect(download.headers.get("content-disposition")).toContain("note.txt");
      expect((await fetch(`${origin}/download?path=../outside.txt`)).status).toBe(400);
      expect((await fetch(`${origin}/download?path=invalid.exe`)).status).toBe(400);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
