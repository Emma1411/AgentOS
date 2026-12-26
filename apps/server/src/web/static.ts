import { readFile, realpath } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: https://narkis.ai",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

async function fileIn(
  directory: string,
  path: string,
): Promise<{ file: string; content: Buffer } | undefined> {
  try {
    const root = await realpath(directory);
    const file = await realpath(resolve(root, `.${path}`));
    if (!file.startsWith(root + sep)) return undefined;
    return { file, content: await readFile(file) };
  } catch {
    return undefined;
  }
}

/** Sert l'interface compilée. Les adresses sans extension renvoient index.html. */
export async function serveDashboard(
  directory: string,
  pathname: string,
  response: ServerResponse,
  head = false,
): Promise<void> {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    path = "/invalide.invalide";
  }
  const found =
    (path === "/" ? undefined : await fileIn(directory, path)) ??
    (extname(path) ? undefined : await fileIn(directory, "/index.html"));
  if (!found) {
    response
      .writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
      })
      .end(head ? undefined : "Introuvable.");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(found.file)] ?? "application/octet-stream",
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // les fichiers d'assets ont un nom unique par version
    "cache-control": path.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-store",
  });
  response.end(head ? undefined : found.content);
}