import { describe, expect, it } from "vitest";
import { parseProviderUrl, extractModelIds } from "../../src/lib/url";
import { chatUrl } from "../../src/lib/llm";

describe("parseProviderUrl", () => {
  it("strips /chat/completions and keeps the version path", () => {
    const parsed = parseProviderUrl("https://api.openai.com/v1/chat/completions");
    expect(parsed.origin).toBe("https://api.openai.com");
    expect(parsed.basePath).toBe("/v1");
    expect(parsed.sld).toBe("openai");
  });

  it("strips /completions", () => {
    expect(parseProviderUrl("https://x.io/api/v1/completions").basePath).toBe("/api/v1");
  });

  it("keeps a bare origin path empty", () => {
    expect(parseProviderUrl("https://openrouter.ai").basePath).toBe("");
  });

  it("derives a provider name from the second-level domain", () => {
    expect(parseProviderUrl("https://api.deepseek.com/v1").sld).toBe("deepseek");
    expect(parseProviderUrl("http://127.0.0.1:8811/v1").sld).toBe("0");
  });
});

describe("chatUrl", () => {
  const model = (base_url: string, endpoint: string) => ({ base_url, endpoint });

  it("appends /chat/completions to a base path", () => {
    expect(chatUrl(model("https://api.openai.com", "/v1"))).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("does not double-append", () => {
    expect(chatUrl(model("https://api.openai.com", "/v1/chat/completions"))).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("handles an empty endpoint as /v1", () => {
    expect(chatUrl(model("https://api.openai.com", ""))).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("tolerates trailing slashes and missing leading slash", () => {
    expect(chatUrl(model("https://api.openai.com/", "v1"))).toBe("https://api.openai.com/v1/chat/completions");
    expect(chatUrl(model("http://127.0.0.1:8811", "/zen/v1"))).toBe("http://127.0.0.1:8811/zen/v1/chat/completions");
    expect(chatUrl(model("https://api.openai.com", "/v1/"))).toBe("https://api.openai.com/v1/chat/completions");
    expect(chatUrl(model("https://api.openai.com", "/v1/chat/completions/"))).toBe("https://api.openai.com/v1/chat/completions");
  });
});

describe("extractModelIds", () => {
  it("reads {data:[{id}]}", () => {
    expect(extractModelIds({ data: [{ id: "a" }, { id: "b" }] })).toEqual(["a", "b"]);
  });
  it("reads {models:[string]}", () => {
    expect(extractModelIds({ models: ["a", "b"] })).toEqual(["a", "b"]);
  });
  it("returns [] for garbage", () => {
    expect(extractModelIds(null)).toEqual([]);
    expect(extractModelIds({ data: "nope" })).toEqual([]);
    expect(extractModelIds({})).toEqual([]);
  });
});
