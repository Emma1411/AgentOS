import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, readdir, rename, rm } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBytes } from "../documents/documents.js";
import type { MissionService } from "../missions/missions.js";
import { MissionError } from "../missions/missions.js";
import { OUTPUT_TYPES, render } from "./formats.js";

const MAX_CONTENT_BYTES = 1_000_000;
const MAX_FILE_BYTES = 8_000_000;
const MAX_FILES_PER_MISSION = 100;
const MAX_DIRECTORY_DEPTH = 20;
const MAX_DIRECTORY_ENTRIES = 5_000;
const VALID_ID = /^[\w-]{1,128}$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export interface OutputFile {
  path: string;
  size: number;
}

function validateRelativePath(path: string): string[] {
  if (!path || path.length > 512 || path.includes("\\") || path.startsWith("/") || isAbsolute(path)) {
    throw new Error("Chemin de fichier invalide.");
  }
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === ".." || part.startsWith(".") ||
      /[<>:"|?*]/.test(part) || [...part].some((char) => char.charCodeAt(0) < 32) ||
      part.endsWith(".") || part.endsWith(" ") || RESERVED.test(part))) {
    throw new Error("Chemin de fichier invalide.");
  }
  if (!OUTPUT_TYPES.includes(extname(segments.at(-1)!).toLowerCase())) {
    throw new Error("Format non pris en charge : xlsx, docx, pdf, csv, json, txt ou md.");
  }
  return segments;
}

function contained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Ensure each output directory is a real directory, never a symlink/junction. */
async function ensureSafeDirectory(root: string, segments: string[]): Promise<string> {
  await mkdir(root, { recursive: true });
  const base = await realpath(root);
  let current = base;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Dossier de sortie invalide.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(current);
    }
    if (!contained(base, await realpath(current))) throw new Error("Chemin refusé.");
  }
  return current;
}

async function safeFilePath(directory: string, segments: string[]): Promise<string> {
  const target = resolve(directory, ...segments);
  if (!contained(directory, target)) throw new Error("Chemin refusé.");
  let current = directory;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Dossier de sortie invalide.");
  }
  const parent = await realpath(resolve(target, ".."));
  if (!contained(directory, parent)) throw new Error("Chemin refusé.");
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Le chemin cible n'est pas un fichier régulier.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return target;
}

async function listAt(directory: string): Promise<OutputFile[]> {
  const files: OutputFile[] = [];
  let entriesSeen = 0;
  async function visit(folder: string, prefix: string, depth = 0): Promise<void> {
    if (depth > MAX_DIRECTORY_DEPTH) throw new Error("Arborescence de livrables trop profonde.");
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      entriesSeen += 1;
      if (entriesSeen > MAX_DIRECTORY_ENTRIES) throw new Error("Trop d'éléments dans le dossier de sortie.");
      if (entry.name.startsWith(".")) continue;
      const full = join(folder, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await visit(full, prefix ? `${prefix}/${entry.name}` : entry.name, depth + 1);
      else if (info.isFile() && OUTPUT_TYPES.includes(extname(entry.name).toLowerCase())) {
        files.push({ path: prefix ? `${prefix}/${entry.name}` : entry.name, size: info.size });
        if (files.length > MAX_FILES_PER_MISSION) throw new Error("Trop de fichiers livrables.");
      }
    }
  }
  await visit(directory, "");
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export async function listOutputFiles(outputDir: string, workspaceId: string, missionId: string): Promise<OutputFile[]> {
  if (!VALID_ID.test(workspaceId) || !VALID_ID.test(missionId)) throw new Error("Identifiant invalide.");
  const directory = await ensureSafeDirectory(outputDir, [workspaceId, missionId]);
  return listAt(directory);
}

/** Save in the workspace/mission namespace; create_file is exclusive, replace_file is explicit. */
export async function writeOutput(
  outputDir: string, workspaceId: string, missionId: string, path: string, content: string, replace = false,
): Promise<OutputFile> {
  if (!VALID_ID.test(workspaceId) || !VALID_ID.test(missionId)) throw new Error("Identifiant invalide.");
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
    throw new Error("Le contenu dépasse la limite autorisée.");
  }
  const segments = validateRelativePath(path);
  const directory = await ensureSafeDirectory(outputDir, [workspaceId, missionId]);
  const parent = segments.slice(0, -1);
  const folder = parent.length ? await ensureSafeDirectory(directory, parent) : directory;
  const target = await safeFilePath(directory, segments);
  const bytes = await render(path, content);
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Le fichier généré dépasse la taille maximale.");
  const existing = await listAt(directory);
  if (!existing.some((file) => file.path === path) && existing.length >= MAX_FILES_PER_MISSION) {
    throw new Error("Nombre maximal de fichiers livrables atteint.");
  }

  if (!replace) {
    let handle;
    try {
      handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      if (handle) await handle.close();
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Ce fichier existe déjà ; utilisez replace_file pour le remplacer.");
      await rm(target, { force: true }).catch(() => undefined);
      throw error;
    }
    await handle.close();
  } else {
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info?.isFile() || info.isSymbolicLink()) throw new Error("replace_file exige un fichier régulier existant.");
    const temporary = join(folder, `.agent-${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      const current = await lstat(target);
      if (!current.isFile() || current.isSymbolicLink()) throw new Error("Le fichier cible a changé.");
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
  return { path, size: bytes.byteLength };
}

export interface FileHttp {
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** GET /api/workspaces/:workspaceId/missions/:missionId/files[?path=...] */
export async function handleFiles(
  request: IncomingMessage, response: ServerResponse, url: URL,
  outputDir: string | undefined, missions: MissionService, http: FileHttp,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/workspaces\/([\w-]+)\/missions\/([\w-]+)\/files(?:\/download)?$/);
  if (!match) return false;
  const [, workspaceId, missionId] = match;
  if (request.method !== "GET") {
    http.send(response, 405, { error: "Méthode non autorisée." });
    return true;
  }
  if (!outputDir) {
    http.send(response, 404, { error: "Les fichiers livrables ne sont pas configurés." });
    return true;
  }
  try {
    missions.get(workspaceId, missionId);
    const download = url.pathname.endsWith("/download");
    if (!download) {
      http.send(response, 200, await listOutputFiles(outputDir, workspaceId, missionId));
      return true;
    }
    const path = url.searchParams.get("path");
    if (!path) {
      http.send(response, 400, { error: "Le paramètre path est obligatoire." });
      return true;
    }
    const segments = validateRelativePath(path);
    const directory = await ensureSafeDirectory(outputDir, [workspaceId, missionId]);
    const target = await safeFilePath(directory, segments);
    // taille vérifiée et contenu lu sur le même fichier ouvert
    const content = await readBytes(target, MAX_FILE_BYTES).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Fichier trop volumineux.") return undefined;
      throw error;
    });
    if (!content) {
      http.send(response, 413, { error: "Le fichier dépasse la taille maximale de téléchargement." });
      return true;
    }
    const name = basename(target);
    response.writeHead(200, {
      "Content-Type": path.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
      "Content-Length": content.byteLength,
      "Content-Disposition": `attachment; filename="${name.replace(/["\\\r\n]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    response.end(content);
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else if ((error as NodeJS.ErrnoException).code === "ENOENT") http.send(response, 404, { error: "Fichier introuvable." });
    else if (error instanceof Error && /invalide|refusé|exige|régulier|Format non pris en charge/.test(error.message)) http.send(response, 400, { error: error.message });
    else {
      console.error("Erreur du service des fichiers livrables.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}
