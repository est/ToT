/**
 * Small helpers for the LIKE-based full-text search (ADR-030).
 * FTS5 can replace this later without changing the API shape.
 */

/** Escape `LIKE` wildcards; pair with `ESCAPE '!'` in SQL. */
export function escapeLike(query: string): string {
  return query.replace(/[!%_]/g, (ch) => `!${ch}`);
}

export interface SearchSnippet {
  field: "user" | "assistant";
  snippet: string;
}

/**
 * Pick the first matching field and return a compact window around the match.
 * Whitespace is collapsed so the sidebar result stays on two lines.
 */
export function buildSnippet(user: string, assistant: string, query: string, radius = 45): SearchSnippet {
  const needle = query.toLowerCase();
  const sources: Array<["user" | "assistant", string]> = [
    ["user", user || ""],
    ["assistant", assistant || ""],
  ];

  for (const [field, text] of sources) {
    if (!needle) continue;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const start = Math.max(0, at - radius);
    const end = Math.min(text.length, at + query.length + radius);
    const body = text
      .slice(start, end)
      .replace(/```[a-zA-Z0-9_+-]*\s*/g, " ")
      .replace(/`/g, "")
      .replace(/#{1,6}\s+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return {
      field,
      snippet: `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`,
    };
  }

  const fallback = (assistant || user || "").slice(0, radius * 2).replace(/\s+/g, " ").trim();
  return { field: "assistant", snippet: fallback };
}
