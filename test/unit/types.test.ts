import { describe, expect, it } from "vitest";
import {
  blobToHex,
  hexToBytes,
  intTo2Bytes,
  bytesToInt,
  packSessionCookie,
  unpackSessionCookie,
  prefixIdxToHexes,
  hexToPrefixBlob,
  prefixDepth,
} from "../../src/lib/types";

describe("hex/blob helpers", () => {
  it("converts blobs to hex", () => {
    expect(blobToHex(new Uint8Array([0, 1, 0xab, 0xff]))).toBe("0001abff");
    expect(blobToHex(new Uint8Array([]))).toBe("");
  });

  it("round-trips hex", () => {
    const bytes = hexToBytes("0001abff");
    expect(Array.from(bytes)).toEqual([0, 1, 0xab, 0xff]);
    expect(blobToHex(bytes)).toBe("0001abff");
  });

  it("packs 2-byte ints big-endian", () => {
    expect(Array.from(intTo2Bytes(1))).toEqual([0, 1]);
    expect(Array.from(intTo2Bytes(0xabcd))).toEqual([0xab, 0xcd]);
    expect(bytesToInt(intTo2Bytes(0x1234))).toBe(0x1234);
  });

  it("splits prefixes", () => {
    expect(prefixIdxToHexes("00010002")).toEqual(["0001", "0002"]);
    expect(hexToPrefixBlob(["0001", "0002"])).toBe("00010002");
    expect(prefixDepth("000100020003")).toBe(3);
    expect(prefixDepth("")).toBe(0);
  });
});

describe("session cookie", () => {
  it("round-trips user id and token", () => {
    const token = new Uint8Array(16).fill(7);
    const cookie = packSessionCookie(42, token);
    const parsed = unpackSessionCookie(cookie);
    expect(parsed).not.toBeNull();
    expect(parsed!.userId).toBe(42);
    expect(parsed!.tokenHex).toBe("07".repeat(16));
  });

  it("handles large user ids without sign issues", () => {
    const token = new Uint8Array(16).fill(1);
    const parsed = unpackSessionCookie(packSessionCookie(0x7fffffff, token));
    expect(parsed!.userId).toBe(0x7fffffff);
  });

  it("rejects malformed cookies", () => {
    expect(unpackSessionCookie("not-base64!!")).toBe(null);
    expect(unpackSessionCookie(btoa("short"))).toBe(null);
  });
});
