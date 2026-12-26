export interface Source {
  url: string;
  title: string;
  engine: string;
}

interface Message {
  role?: string;
  tool_name?: unknown;
  tool_call_id?: unknown;
  content?: unknown;
  tool_calls?: Array<{
    id: string;
    function: { name: string; arguments: string };
  }> | null;
}

/** Sources réellement consultées, relevées dans les résultats d'outils et non dans le texte du modèle. */
export function collectSources(messages: readonly unknown[]): Source[] {
  const found: Source[] = [];
  const pages = new Map<string, string>();
  for (const message of messages as Message[]) {
    for (const call of message.tool_calls ?? []) {
      if (call.function.name !== "read_web_page") continue;
      try {
        pages.set(call.id, String(JSON.parse(call.function.arguments).url));
      } catch {
        // arguments illisibles : la lecture a échoué
      }
    }
    if (
      message.role !== "tool" ||
      typeof message.content !== "string" ||
      message.content.startsWith("Error:")
    )
      continue;
    if (message.tool_name === "web_search") {
      try {
        const { engine, results } = JSON.parse(message.content) as {
          engine: string;
          results?: Source[];
        };
        for (const { url, title } of results ?? [])
          found.push({ url, title, engine });
      } catch {
        // recherche sans résultat exploitable
      }
    }
    const page = pages.get(String(message.tool_call_id));
    if (page) found.push({ url: page, title: page, engine: "lecture" });
  }
  return found;
}

/** Adresses citées dans un texte mais jamais consultées. */
export function unverifiedUrls(
  text: string,
  sources: readonly Source[],
): string[] {
  const normalize = (url: string) =>
    url.replace(/[.,;:!?)\]}'"»]+$/, "").replace(/\/$/, "");
  const known = new Set(sources.map((source) => normalize(source.url)));
  return [
    ...new Set(
      (text.match(/https?:\/\/[^\s<>"]+/g) ?? []).map(normalize),
    ),
  ].filter((url) => !known.has(url));
}