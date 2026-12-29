import type { SqliteRunStore } from "../persistence/run-store.js";

const MAX_RESULTS = 4;
const MAX_CHARS = 6_000;
const STOPWORDS = new Set(("les des une pour dans avec sur par est sont que qui aux ces ses son pas plus " +
  "the and for with that this from are was").split(" "));

export interface Knowledge { id: string; content: string; source: string; teamId: string | null }

export function words(text: string): string[] {
  return (text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter((word) => !STOPWORDS.has(word))
    .map((word) => word.replace(/[sx]$/, ""));
}

/** Classe par mots communs ; un mot rare pèse plus qu'un mot présent partout. */
export function rank<T extends { content: string; source: string }>(entries: T[], query: string): T[] {
  const terms = [...new Set(words(query))];
  const documents = entries.map((entry) => words(`${entry.source} ${entry.content}`));
  const weights = terms.map((term) => Math.log(1 + entries.length / (1 + documents.filter((d) => d.includes(term)).length)));
  return entries
    .map((entry, index) => ({
      entry,
      score: terms.reduce((sum, term, i) => {
        const count = documents[index].filter((word) => word === term).length;
        return sum + weights[i] * (count / (count + 1.2));
      }, 0),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.entry);
}

/** Connaissances visibles : tout le workspace, plus l'équipe demandée. */
export function visibleKnowledge(store: SqliteRunStore, workspaceId: string, teamId: string | null): Knowledge[] {
  return store.connection
    .prepare("SELECT data FROM shared_memory WHERE workspace_id = ? AND (team_id IS NULL OR team_id = ?) ORDER BY rowid DESC")
    .all(workspaceId, teamId)
    .map((row) => JSON.parse(String(row.data)) as Knowledge);
}

/** Les passages les plus utiles à la tâche d'un agent, avec une taille bornée. */
export function recall(store: SqliteRunStore, workspaceId: string, agentId: string, query: string): Knowledge[] {
  const profile = store.connection
    .prepare("SELECT team_id FROM agent_profiles WHERE agent_id = ? AND workspace_id = ?")
    .get(agentId, workspaceId);
  const entries = visibleKnowledge(store, workspaceId, (profile?.team_id as string | null) ?? null);
  let size = 0;
  return rank(entries, query).slice(0, MAX_RESULTS).filter((entry) => (size += entry.content.length) <= MAX_CHARS);
}