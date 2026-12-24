import { Account, Keypair, MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, test } from "vitest";
import { intentHash } from "../src/validate.js";
import { DESTINATION, ISSUER, order } from "./helpers.js";

const ACCOUNT = Keypair.random().publicKey();

describe("validateOrder", () => {
  test("defaults to the native asset and no custom memo", () => {
    expect(order()).toEqual({
      orderId: "invoice-1042",
      destination: DESTINATION,
      amount: "25.0000000",
      asset: "native",
      memo: null,
    });
  });

  test("accepts issued assets and muxed destinations", () => {
    const muxed = new MuxedAccount(new Account(DESTINATION, "0"), "7").accountId();
    const valid = order({ destination: muxed, asset: { code: "USDC", issuer: ISSUER } });
    expect(valid.destination).toBe(muxed);
    expect(valid.asset).toBe(`USDC:${ISSUER}`);
  });

  test.each(["0.0000001", "922337203685.4775807"])("accepts the limit amount %s", (amount) => {
    expect(order({ amount }).amount).toBe(amount);
  });

  test.each(["0", "0.0000000", "-1", "+1", "1e3", " 1", "1.", ".5", "", "1.12345678", "922337203685.4775808"])(
    "rejects amount %j",
    (amount) => {
      expect(() => order({ amount })).toThrow(TypeError);
    },
  );

  test("rejects numeric amounts", () => {
    expect(() => order({ amount: 25 as never })).toThrow(TypeError);
  });

  test.each([
    ["empty", ""],
    ["malformed", "GABC"],
    ["contract", StrKey.encodeContract(Buffer.alloc(32))],
    ["secret key", Keypair.random().secret()],
  ])("rejects a %s destination without echoing it", (_name, destination) => {
    expect(() => order({ destination })).toThrow(/^destination must be/);
  });

  test("rejects invalid orderId, asset and memo", () => {
    expect(() => order({ orderId: "" })).toThrow(TypeError);
    expect(() => order({ asset: { code: "TOO-LONG-CODE!", issuer: ISSUER } })).toThrow(TypeError);
    expect(() => order({ asset: { code: "USDC", issuer: "GABC" } })).toThrow(TypeError);
    expect(() => order({ memo: "" })).toThrow(TypeError);
    expect(() => order({ memo: "ñ".repeat(15) })).toThrow(TypeError); // 30 bytes
  });
});

describe("intentHash", () => {
  test("ignores how the same amount is written", () => {
    expect(intentHash(ACCOUNT, order({ amount: "25.0" }))).toBe(intentHash(ACCOUNT, order()));
  });

  test("changes with every payment detail and with the paying account", () => {
    const hashes = [
      intentHash(ACCOUNT, order()),
      intentHash(ISSUER, order()),
      intentHash(ACCOUNT, order({ amount: "26" })),
      intentHash(ACCOUNT, order({ destination: ISSUER })),
      intentHash(ACCOUNT, order({ memo: "x" })),
      intentHash(ACCOUNT, order({ asset: { code: "USDC", issuer: ISSUER } })),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});
