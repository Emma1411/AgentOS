import { closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

const MAX_BYTES = 1_000_000;

/** Masque ce qui ressemble à une clé avant d'écrire sur le disque. */
export function redact(text: string): string {
  return text.replace(/\b(sk|tvly|gsk)-[\w-]{8,}/g, "[clé masquée]").replace(/Bearer\s+[\w.~+/-]+=*/gi, "Bearer [masqué]");
}

/** Recopie les erreurs et avertissements dans un fichier lisible, avec une taille bornée. */
export function installFileLog(directory: string): { file: string; write(message: string): void; restore(): void } {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "agentia.log");
  const write = (message: string) => {
    try {
      const fd = openSync(file, "a", 0o600);
      let size: number;
      try {
        writeSync(fd, `${new Date().toISOString()} ${redact(message)}\n`);
        size = fstatSync(fd).size;
      } finally {
        closeSync(fd);
      }
      if (size > MAX_BYTES) renameSync(file, `${file}.1`);
    } catch {
      // Un journal indisponible ne doit jamais arrêter l'application.
    }
  };
  const original = { error: console.error, warn: console.warn };
  for (const level of ["error", "warn"] as const) {
    console[level] = (...args: unknown[]) => {
      write(`[${level}] ${format(...args)}`);
      original[level](...args);
    };
  }
  return { file, write, restore: () => { Object.assign(console, original); } };
}