import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, test } from "vitest";
import { OrderConflictError } from "../src/errors.js";
import { Store } from "../src/store.js";
import { signPayment } from "../src/transaction.js";
import { order } from "./helpers.js";

const signer = Keypair.random();
const ACCOUNT = signer.publicKey();
const SEQUENCE = 9_223_372_036_854_775_001n;
const NOW = 1_798_000_000;

let dir: string;
let stores: Store[];

function open(): Store {
  const store = new Store(join(dir, "payonce.db"));
  stores = [...stores, store];
  return store;
}

function attempt(maxTime = NOW + 60) {
  const signed = signPayment({ signer, networkPassphrase: Networks.TESTNET, sequence: SEQUENCE, maxTime, order: order() });
  return { ...signed, orderId: "invoice-1042", createdAt: NOW };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "payonce-"));
  stores = [];
});

afterEach(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("claims a new order and returns it open on later calls", () => {
  const store = open();
  const first = store.claim(ACCOUNT, order(), NOW);
  expect(first).toMatchObject({ kind: "claimed", order: { status: "OPEN", sequence: null, amount: "25.0000000" } });
  expect(store.claim(ACCOUNT, order(), NOW)).toEqual(first);
  expect(store.get("missing")).toBeNull();
});

test("rejects the same orderId with other details", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  expect(() => store.claim(ACCOUNT, order({ amount: "26" }), NOW)).toThrow(OrderConflictError);
  expect(store.get("invoice-1042")?.amount).toBe("25.0000000");
});

test("allows one open order per account, across connections", () => {
  const [a, b] = [open(), open()];
  a.claim(ACCOUNT, order(), NOW);
  expect(b.claim(ACCOUNT, order({ orderId: "second" }), NOW)).toEqual({ kind: "busy", openOrderId: "invoice-1042" });
  expect(b.get("second")).toBeNull();
  expect(b.claim(Keypair.random().publicKey(), order({ orderId: "other" }), NOW).kind).toBe("claimed");
});

test("the first reserved sequence wins and keeps 64-bit precision", () => {
  const [a, b] = [open(), open()];
  a.claim(ACCOUNT, order(), NOW);
  expect(a.reserveSequence("invoice-1042", SEQUENCE, NOW)).toBe(SEQUENCE);
  expect(b.reserveSequence("invoice-1042", SEQUENCE + 1n, NOW)).toBe(SEQUENCE);
});

test("a signed attempt survives a restart and is ready to resend", () => {
  const before = open();
  before.claim(ACCOUNT, order(), NOW);
  before.reserveSequence("invoice-1042", SEQUENCE, NOW);
  const signed = attempt();
  expect(before.addAttempt(signed, 0)).toBe(true);
  before.close();

  const after = open();
  expect(after.openOrders(ACCOUNT).map((o) => o.orderId)).toEqual(["invoice-1042"]);
  expect(after.attempts("invoice-1042", SEQUENCE)).toEqual([
    { ...signed, sentCount: 0, lastError: null },
  ]);
});

test("only one of two racing signers can save the next attempt", () => {
  const [a, b] = [open(), open()];
  a.claim(ACCOUNT, order(), NOW);
  a.reserveSequence("invoice-1042", SEQUENCE, NOW);
  expect(a.addAttempt(attempt(NOW + 60), 0)).toBe(true);
  expect(b.addAttempt(attempt(NOW + 61), 0)).toBe(false);
  expect(b.addAttempt(attempt(NOW + 120), 1)).toBe(true);
  expect(a.attempts("invoice-1042", SEQUENCE)).toHaveLength(2);
});

test("refuses attempts without the reserved sequence", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  expect(store.addAttempt(attempt(), 0)).toBe(false);
  store.reserveSequence("invoice-1042", SEQUENCE + 1n, NOW);
  expect(store.addAttempt(attempt(), 0)).toBe(false);
});

test("records sends and their last error", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.reserveSequence("invoice-1042", SEQUENCE, NOW);
  const signed = attempt();
  store.addAttempt(signed, 0);
  store.recordSend(signed.hash, "timeout");
  store.recordSend(signed.hash, null);
  expect(store.attempts("invoice-1042", SEQUENCE)[0]).toMatchObject({ sentCount: 2, lastError: null });
});

test("a paid order is final and frees the account", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.reserveSequence("invoice-1042", SEQUENCE, NOW);
  const signed = attempt();
  store.addAttempt(signed, 0);

  expect(store.finish("invoice-1042", { status: "PAID", hash: signed.hash, ledger: 9 }, { sequence: SEQUENCE, attempts: 1 }, NOW)).toBe(true);
  expect(store.finish("invoice-1042", { status: "UNKNOWN", reason: "history_gap" }, { sequence: SEQUENCE, attempts: 1 }, NOW)).toBe(false);
  expect(store.claim(ACCOUNT, order(), NOW)).toMatchObject({
    kind: "claimed",
    order: { status: "PAID", finalHash: signed.hash, finalLedger: 9 },
  });
  expect(store.claim(ACCOUNT, order({ orderId: "second" }), NOW).kind).toBe("claimed");
});

test("a failed order keeps its result code", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.finish("invoice-1042", { status: "FAILED", hash: "ab", ledger: 9, resultCode: "paymentNoTrust" }, { sequence: null, attempts: 0 }, NOW);
  expect(store.get("invoice-1042")).toMatchObject({ status: "FAILED", resultCode: "paymentNoTrust", finalHash: "ab" });
});

test("a verdict that missed a newer attempt cannot close the order", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.reserveSequence("invoice-1042", SEQUENCE, NOW);
  store.addAttempt(attempt(NOW + 60), 0);
  store.addAttempt(attempt(NOW + 120), 1);
  expect(store.finish("invoice-1042", { status: "NOT_INCLUDED", reason: "expired", ledger: 7 }, { sequence: SEQUENCE, attempts: 1 }, NOW)).toBe(false);
  expect(store.get("invoice-1042")?.status).toBe("OPEN");
});

test("a late verdict about an earlier sequence cannot close a reopened order", () => {
  const [a, b] = [open(), open()];
  const verdict = { status: "NOT_INCLUDED", reason: "sequence_taken", ledger: 7 } as const;
  const basis = { sequence: SEQUENCE, attempts: 1 };
  a.claim(ACCOUNT, order(), NOW);
  a.reserveSequence("invoice-1042", SEQUENCE, NOW);
  a.addAttempt(attempt(), 0);
  expect(b.finish("invoice-1042", verdict, basis, NOW)).toBe(true);
  b.claim(ACCOUNT, order(), NOW);
  b.reserveSequence("invoice-1042", SEQUENCE + 1n, NOW);
  expect(b.addAttempt({ ...attempt(NOW + 90), sequence: SEQUENCE + 1n }, 0)).toBe(true);

  expect(a.finish("invoice-1042", verdict, basis, NOW)).toBe(false);
  expect(a.get("invoice-1042")).toMatchObject({ status: "OPEN", sequence: SEQUENCE + 1n });
});

test("a not-included order releases its sequence and can be reopened", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.reserveSequence("invoice-1042", SEQUENCE, NOW);
  store.addAttempt(attempt(), 0);
  store.finish("invoice-1042", { status: "NOT_INCLUDED", reason: "expired", ledger: 7 }, { sequence: SEQUENCE, attempts: 1 }, NOW);
  expect(store.get("invoice-1042")).toMatchObject({ status: "NOT_INCLUDED", reason: "expired", sequence: null });

  expect(store.claim(ACCOUNT, order({ orderId: "second" }), NOW).kind).toBe("claimed");
  expect(store.claim(ACCOUNT, order(), NOW)).toEqual({ kind: "busy", openOrderId: "second" });
  store.finish("second", { status: "NOT_INCLUDED", reason: "expired", ledger: 7 }, { sequence: null, attempts: 0 }, NOW);
  expect(store.claim(ACCOUNT, order(), NOW)).toMatchObject({
    kind: "claimed",
    order: { status: "OPEN", reason: null, sequence: null },
  });
});

test("remembers the latest ledger that settled an order, also after reopening it", () => {
  const store = open();
  expect(store.settledLedger(ACCOUNT)).toBe(0);
  store.claim(ACCOUNT, order(), NOW);
  store.finish("invoice-1042", { status: "NOT_INCLUDED", reason: "expired", ledger: 7 }, { sequence: null, attempts: 0 }, NOW);
  store.claim(ACCOUNT, order(), NOW);
  expect(store.settledLedger(ACCOUNT)).toBe(7);
});

test("does not reserve a sequence for a settled order", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.finish("invoice-1042", { status: "PAID", hash: "ab", ledger: 9 }, { sequence: null, attempts: 0 }, NOW);
  expect(store.reserveSequence("invoice-1042", SEQUENCE, NOW)).toBeNull();
});

test("the secret key never reaches the database files", () => {
  const store = open();
  store.claim(ACCOUNT, order(), NOW);
  store.reserveSequence("invoice-1042", SEQUENCE, NOW);
  store.addAttempt(attempt(), 0);

  const files = readdirSync(dir).map((name) => readFileSync(join(dir, name)));
  expect(files.some((file) => file.includes(ACCOUNT))).toBe(true);
  for (const file of files) {
    expect(file.includes(signer.secret())).toBe(false);
    expect(file.includes(Buffer.from(signer.rawSecretKey()))).toBe(false);
  }
});
