import { describe, expect, it } from "vitest";
import { buildSnippet, escapeLike } from "../../src/lib/search";

describe("escapeLike", () => {
  it("escapes SQL LIKE wildcards with !", () => {
    expect(escapeLike("100%")).toBe("100!%");
    expect(escapeLike("a_b")).toBe("a!_b");
    expect(escapeLike("!bang")).toBe("!!bang");
    expect(escapeLike("plain 中文")).toBe("plain 中文");
  });
});

describe("buildSnippet", () => {
  it("prefers a user-content match", () => {
    const result = buildSnippet("tell me about Alpha", "nothing here", "alpha");
    expect(result.field).toBe("user");
    expect(result.snippet).toBe("tell me about Alpha");
  });

  it("falls back to assistant content", () => {
    const result = buildSnippet("q", "the deterministic alpha section", "ALPHA");
    expect(result.field).toBe("assistant");
    expect(result.snippet).toContain("alpha section");
  });

  it("adds ellipses and collapses whitespace around the match", () => {
    const text = "x".repeat(100) + "\n\n  needle  \n" + "y".repeat(100);
    const result = buildSnippet("", text, "needle", 20);
    expect(result.snippet.startsWith("…")).toBe(true);
    expect(result.snippet.endsWith("…")).toBe(true);
    expect(result.snippet).toContain("needle");
    expect(result.snippet).not.toContain("\n");
  });

  it("keeps the beginning/end when the match is near an edge", () => {
    const start = buildSnippet("needle at the start", "", "needle", 20);
    expect(start.snippet.startsWith("…")).toBe(false);
    const end = buildSnippet("the end is needle", "", "needle", 20);
    expect(end.snippet.endsWith("…")).toBe(false);
  });

  it("strips code fences and backticks from snippets", () => {
    const text = "before ```text\nmock-beta seed=1\n``` after";
    const result = buildSnippet("", text, "mock-beta");
    expect(result.snippet).not.toContain("```");
    expect(result.snippet).not.toContain("`");
    expect(result.snippet).toContain("mock-beta");
  });

  it("returns a fallback window when the query is not found", () => {
    const result = buildSnippet("", "some answer text", "missing", 5);
    expect(result.field).toBe("assistant");
    expect(result.snippet).toBe("some answe");
  });

  it("handles empty input", () => {
    expect(buildSnippet("", "", "x")).toEqual({ field: "assistant", snippet: "" });
  });
});
