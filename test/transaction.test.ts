import { createHash } from "node:crypto";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { expect, test } from "vitest";
import { parseSigned, resultCode, signPayment } from "../src/transaction.js";
import { DESTINATION, INSUFFICIENT_BALANCE, ISSUER, NO_TRUST, OP_BAD_AUTH, order } from "./helpers.js";

const signer = Keypair.random();
// Larger than Number.MAX_SAFE_INTEGER: must not lose precision.
const SEQUENCE = 9_223_372_036_854_775_001n;
const base = { signer, networkPassphrase: Networks.TESTNET, sequence: SEQUENCE, maxTime: 1_800_000_000 };

test("signs a payment with the exact sequence, deadline and details", () => {
  const signed = signPayment({ ...base, order: order({ asset: { code: "USDC", issuer: ISSUER } }) });
  const tx = parseSigned(signed.xdr, Networks.TESTNET);

  expect(signed).toMatchObject({ sequence: SEQUENCE, maxTime: 1_800_000_000 });
  expect(signed.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(Buffer.from(tx.hash()).toString("hex")).toBe(signed.hash);
  expect(tx.source).toBe(signer.publicKey());
  expect(tx.sequence).toBe(SEQUENCE.toString());
  expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: "1800000000" });
  expect(tx.signatures).toHaveLength(1);
  expect(tx.operations).toHaveLength(1);
  const [payment] = tx.operations;
  if (payment?.type !== "payment") throw new Error("expected a payment");
  expect(payment.destination).toBe(DESTINATION);
  expect(payment.amount).toBe("25.0000000");
  expect(payment.asset.toString()).toBe(`USDC:${ISSUER}`);
});

test("uses sha256(orderId) as memo hash unless a memo is given", () => {
  const byDefault = parseSigned(signPayment({ ...base, order: order() }).xdr, Networks.TESTNET);
  const custom = parseSigned(signPayment({ ...base, order: order({ memo: "ref 7" }) }).xdr, Networks.TESTNET);

  expect(byDefault.memo.type).toBe("hash");
  expect(Buffer.from(byDefault.memo.value as Uint8Array).toString("hex")).toBe(
    createHash("sha256").update("invoice-1042").digest("hex"),
  );
  expect(custom.memo.type).toBe("text");
  expect(Buffer.from(custom.memo.value as Uint8Array).toString()).toBe("ref 7");
});

test("resultCode reports the most specific reason", () => {
  expect(resultCode(NO_TRUST)).toBe("paymentNoTrust");
  expect(resultCode(OP_BAD_AUTH)).toBe("opBadAuth");
  expect(resultCode(INSUFFICIENT_BALANCE)).toBe("txInsufficientBalance");
});
