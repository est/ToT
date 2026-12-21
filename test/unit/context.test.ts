import { describe, expect, it } from "vitest";
import {
  buildContextMessages,
  childPrefix,
  fetchPathNodes,
  nextIdxHex,
  parentHex,
  parseHeadings,
  parsePrefix,
} from "../../src/lib/context";

describe("node ids", () => {
  it("starts at 0001", () => {
    expect(nextIdxHex(undefined)).toBe("0001");
    expect(nextIdxHex(null)).toBe("0001");
    expect(nextIdxHex("")).toBe("0001");
  });

  it("increments 2-byte big-endian ids", () => {
    expect(nextIdxHex("0001")).toBe("0002");
    expect(nextIdxHex("0009")).toBe("000a");
    expect(nextIdxHex("00ff")).toBe("0100");
    expect(nextIdxHex("abcd")).toBe("abce");
  });

  it("refuses to overflow", () => {
    expect(() => nextIdxHex("ffff")).toThrow(/full/);
  });

  it("splits prefixes into 4-char groups", () => {
    expect(parsePrefix("")).toEqual([]);
    expect(parsePrefix("0001")).toEqual(["0001"]);
    expect(parsePrefix("00010002")).toEqual(["0001", "0002"]);
    expect(parsePrefix("00010002abc")).toEqual(["0001", "0002"]); // trailing junk ignored
  });

  it("derives the parent from the prefix", () => {
    expect(parentHex("")).toBe(null);
    expect(parentHex("0001")).toBe("0001");
    expect(parentHex("00010002")).toBe("0002");
  });

  it("builds child prefixes", () => {
    expect(childPrefix("", "0001")).toBe("0001");
    expect(childPrefix("0001", "0002")).toBe("00010002");
  });
});

describe("context budget (ADR-027)", () => {
  const nodes = [
    { user_content: "u1", assistant_content: "a1" },
    { user_content: "u2", assistant_content: "a2" },
    { user_content: "u3", assistant_content: "a3" },
  ];

  it("keeps everything that fits, in user/assistant order", () => {
    const ctx = buildContextMessages(nodes, 1000);
    expect(ctx.dropped).toBe(0);
    expect(ctx.messages).toEqual([
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
    ]);
  });

  it("drops the oldest whole nodes first and adds a note", () => {
    const ctx = buildContextMessages(nodes, 4);
    expect(ctx.dropped).toBe(2);
    expect(ctx.messages[0].role).toBe("system");
    expect(ctx.messages[0].content).toMatch(/2 earlier node/);
    expect(ctx.messages.slice(1)).toEqual([
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
    ]);
  });

  it("truncates the newest node when it alone is over budget", () => {
    const long = [{ user_content: "u".repeat(5000), assistant_content: "a".repeat(5000) }];
    const ctx = buildContextMessages(long, 4000);
    expect(ctx.messages[0].role).toBe("user");
    expect(ctx.messages[0].content.length).toBeLessThan(2000);
    expect(ctx.messages[1].role).toBe("assistant");
    expect(ctx.messages[1].content).toContain("truncated");
    expect(ctx.chars).toBeLessThanOrEqual(4000);
  });

  it("handles an empty path", () => {
    expect(buildContextMessages([], 1000)).toEqual({ messages: [], dropped: 0, chars: 0 });
  });

  it("does not emit a dangling assistant message", () => {
    const ctx = buildContextMessages([{ user_content: "q", assistant_content: "" }], 1000);
    expect(ctx.messages).toEqual([{ role: "user", content: "q" }]);
  });
});

describe("fetchPathNodes", () => {
  const bytes = (hex: string) => new Uint8Array(hex.match(/.{2}/g)!.map(b => parseInt(b, 16)));
  const rows = [
    { idx: bytes("0001"), user_content: "u1", assistant_content: "a1" },
    { idx: bytes("001a"), user_content: "u26", assistant_content: "a26" },
    { idx: bytes("001b"), user_content: "u27", assistant_content: "a27" },
  ];
  const env = {
    DB: {
      prepare: () => ({
        bind: () => ({ all: async () => ({ results: rows }) }),
      }),
    },
  } as any;

  it("resolves uppercase prefix hex against lowercase blob keys", async () => {
    // D1's hex() returns uppercase, blobToHex returns lowercase. Ancestors whose
    // ids contain a-f used to be silently dropped from the context.
    const nodes = await fetchPathNodes(env, "conv", "0001001A", "001B");
    expect(nodes.map(n => n.user_content)).toEqual(["u1", "u26", "u27"]);
  });

  it("returns an empty list for a root node", async () => {
    expect(await fetchPathNodes(env, "conv", "", "")).toEqual([]);
  });
});

describe("parseHeadings", () => {  it("extracts ## headings only", () => {
    const md = "# H1\n## Alpha\ntext\n### Not a branch\n## Beta ##\n";
    expect(parseHeadings(md)).toEqual(["Alpha", "Beta ##"]);
  });

  it("ignores headings without a space", () => {
    expect(parseHeadings("##NoSpace")).toEqual([]);
  });

  it("ignores ## inside fenced code blocks", () => {
    const md = "## Real\n```md\n## Not a heading\n```\n## After\n~~~\n## Also not\n~~~\n";
    expect(parseHeadings(md)).toEqual(["Real", "After"]);
  });

  it("returns [] for empty input", () => {
    expect(parseHeadings("")).toEqual([]);
  });
});
