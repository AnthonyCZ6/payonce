import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AccountBusyError, AccountNotFoundError, OrderConflictError, PayOnce, type PayOnceConfig } from "../src/index.js";
import { DESTINATION, NO_TRUST } from "./helpers.js";
import { Store } from "../src/store.js";
import { HORIZON, SimNetwork } from "./sim.js";

const signer = Keypair.random();
const ACCOUNT = signer.publicKey();
const START_SEQUENCE = 9_223_372_036_854_770_000n;
const ORDER = { orderId: "invoice-1042", destination: DESTINATION, amount: "25" };
const SECOND = { ...ORDER, orderId: "invoice-1043" };

let dir: string;
let net: SimNetwork;
let opened: PayOnce[];

function config(overrides: Partial<PayOnceConfig> = {}): PayOnceConfig {
  return {
    secretKey: signer.secret(),
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "https://rpc.test",
    horizonUrl: HORIZON,
    dbPath: join(dir, "payonce.db"),
    ...overrides,
  };
}

function open(overrides: Partial<PayOnceConfig> = {}): PayOnce {
  const payOnce = new PayOnce(config(overrides), { server: net.server as never, pollMs: 2, absenceConfirmMs: 20 });
  opened = [...opened, payOnce];
  return payOnce;
}

const memoOf = (orderId: string) => createHash("sha256").update(orderId).digest("hex");
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 4_000, interval: 3 });

/** Waits until ledger time has advanced by the given seconds. */
function ledgerTime(seconds: number) {
  const target = net.closeTime + seconds;
  return eventually(() => expect(net.closeTime).toBeGreaterThan(target));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "payonce-"));
  net = new SimNetwork();
  net.sequences.set(ACCOUNT, START_SEQUENCE);
  opened = [];
  vi.stubGlobal("fetch", net.fetch);
  vi.spyOn(process, "emitWarning").mockImplementation(() => {});
});

afterEach(() => {
  for (const payOnce of opened) payOnce.close();
  net.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

test("pays an order once and answers later calls without sending", async () => {
  const payOnce = open();
  const result = await payOnce.pay(ORDER);
  expect(result).toEqual({ status: "PAID", hash: net.sent[0], ledger: net.paid()[0]?.ledger });
  expect(net.paid()[0]?.memo).toBe(memoOf(ORDER.orderId));

  const sends = net.sent.length;
  expect(await payOnce.pay({ ...ORDER, amount: "25.0" })).toEqual(result);
  expect(net.sent).toHaveLength(sends);
});

test("every transaction is on disk before it reaches the network", async () => {
  net.fault = "drop-request";
  const reader = new Store(join(dir, "payonce.db"));
  const savedWhenSent: boolean[] = [];
  net.onSend = (hash) => {
    const sequence = reader.get(ORDER.orderId)?.sequence ?? 0n;
    savedWhenSent.push(reader.attempts(ORDER.orderId, sequence).some((a) => a.hash === hash));
  };
  await open({ timeoutSeconds: 20, maxAttempts: 2 }).pay(ORDER);
  reader.close();
  expect(new Set(net.sent).size).toBe(2);
  expect(savedWhenSent.every(Boolean)).toBe(true);
});

test("20 simultaneous calls sign a single transaction", async () => {
  const payOnce = open();
  const results = await Promise.all(Array.from({ length: 20 }, () => payOnce.pay(ORDER)));
  expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
  expect(results[0]?.status).toBe("PAID");
  expect(new Set(net.sent).size).toBe(1);
  expect(net.paid()).toHaveLength(1);
});

test("two processes sharing the database pay once", async () => {
  const [a, b] = [open(), open()];
  const results = await Promise.all([a.pay(ORDER), b.pay(ORDER), a.pay(ORDER), b.pay(ORDER)]);
  expect(results.map((r) => r.status)).toEqual(["PAID", "PAID", "PAID", "PAID"]);
  expect(net.paid()).toHaveLength(1);
});

test("two processes that keep losing every request still share one sequence", async () => {
  net.fault = "drop-request";
  const [a, b] = [open({ timeoutSeconds: 30 }), open({ timeoutSeconds: 30 })];
  const pending = Promise.all([a.pay(ORDER), b.pay(ORDER)]);
  await eventually(() => expect(new Set(net.sent).size).toBeGreaterThan(1));
  net.fault = "pass";
  await pending;
  await a.pay(ORDER);
  expect(net.paid()).toHaveLength(1);
  expect(net.paid()[0]?.sequence).toBe(START_SEQUENCE + 1n);
});

test("rejects an orderId reused with other details, also while it is being paid", async () => {
  const payOnce = open();
  const first = payOnce.pay(ORDER);
  await expect(payOnce.pay({ ...ORDER, amount: "26" })).rejects.toThrow(OrderConflictError);
  expect((await first).status).toBe("PAID");
});

test("a lost response never causes a second payment", async () => {
  net.fault = "drop-response";
  const payOnce = open();
  for (let call = 0; call < 5; call++) expect((await payOnce.pay(ORDER)).status).toBe("PAID");
  expect(net.paid()).toHaveLength(1);
});

test("signs again with the same sequence only after the first transaction expired", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 60 });
  const pending = payOnce.pay(ORDER);
  const start = net.closeTime;
  await eventually(() => expect(new Set(net.sent).size).toBe(2));
  expect(net.closeTime).toBeGreaterThan(start + 60);
  net.fault = "pass";
  expect((await pending).status).toBe("PAID");
  expect(net.paid()).toHaveLength(1);
  expect(net.paid()[0]?.sequence).toBe(START_SEQUENCE + 1n);
});

test("reports NOT_INCLUDED after maxAttempts and can be paid later", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 20, maxAttempts: 2 });
  expect(await payOnce.pay(ORDER)).toEqual({ status: "NOT_INCLUDED", reason: "expired", lastError: "request dropped" });
  expect(new Set(net.sent).size).toBe(2);
  expect(await payOnce.status(ORDER.orderId)).toMatchObject({ status: "NOT_INCLUDED" });

  net.fault = "pass";
  payOnce.close();
  expect((await open().pay(ORDER)).status).toBe("PAID");
  expect(net.paid()).toHaveLength(1);
});

test("TRY_AGAIN_LATER resends the same transaction", async () => {
  net.fault = "try-again";
  const payOnce = open();
  const pending = payOnce.pay(ORDER);
  await eventually(() => expect(net.sent.length).toBeGreaterThan(2));
  net.fault = "pass";
  expect((await pending).status).toBe("PAID");
  expect(new Set(net.sent).size).toBe(1);
});

test("reports a sequence taken by another system, without paying", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 3_600 });
  const pending = payOnce.pay(ORDER);
  await eventually(() => expect(net.sent.length).toBeGreaterThan(0));
  net.foreignTransaction(ACCOUNT);
  expect(await pending).toMatchObject({ status: "NOT_INCLUDED", reason: "sequence_taken" });
  expect(net.paid()).toHaveLength(0);
  expect(process.emitWarning).toHaveBeenCalledWith(expect.stringContaining("dedicated"), expect.anything());

  net.fault = "pass";
  expect((await payOnce.pay(ORDER)).status).toBe("PAID");
  expect(net.paid()[0]?.sequence).toBe(START_SEQUENCE + 2n);
});

test.each([false, true])("a lagging Horizon replica cannot hide a payment (history gap: %s)", async (gap) => {
  net.fault = "drop-response";
  net.rpcForgets = true;
  net.horizonHistoryGap = gap;
  net.horizonMisses = 1;
  const payOnce = open({ timeoutSeconds: 3_600 });
  await payOnce.pay(ORDER, { waitMs: 0 });
  await eventually(() => expect(net.paid()).toHaveLength(1));
  expect((await payOnce.status(ORDER.orderId))?.status).toBe("PENDING"); // Uses up the lagging answer.
  net.horizonMisses = 1;
  expect(await payOnce.pay(ORDER)).toMatchObject({ status: "PAID", hash: net.sent[0] });
  expect(net.paid()).toHaveLength(1);
});

test("a gap in Horizon's history is UNKNOWN once confirmed", async () => {
  net.fault = "drop-response";
  net.rpcForgets = true;
  net.horizonHistoryGap = true;
  net.horizonMisses = Number.POSITIVE_INFINITY;
  const payOnce = open({ timeoutSeconds: 3_600 });
  expect(await payOnce.pay(ORDER)).toEqual({ status: "UNKNOWN", reason: "history_gap" });
});

test("an absence seen in an earlier round does not count as confirmation", async () => {
  net.fault = "drop-request";
  const [a, b] = [open({ timeoutSeconds: 36_000 }), open({ timeoutSeconds: 36_000 })];
  await a.pay(ORDER, { waitMs: 0 });
  net.foreignTransaction(ACCOUNT);
  expect((await a.pay(ORDER, { waitMs: 0 })).status).toBe("PENDING"); // a sees the absence once.
  expect(await b.pay(ORDER)).toMatchObject({ reason: "sequence_taken" }); // b confirms it.

  net.fault = "drop-response";
  net.rpcForgets = true;
  await b.pay(ORDER, { waitMs: 0 });
  await eventually(() => expect(net.paid()).toHaveLength(1));
  net.horizonMisses = 1;
  expect((await a.pay(ORDER, { waitMs: 0 })).status).toBe("PENDING");
  expect((await a.pay(ORDER)).status).toBe("PAID");
  expect(net.paid()).toHaveLength(1);
});

test("one replica that does not know the account yet cannot settle the order", async () => {
  net.fault = "drop-response";
  net.rpcForgets = true;
  const payOnce = open();
  await payOnce.pay(ORDER, { waitMs: 0 });
  net.staleReads = [{ ledger: net.ledger + 1_000, sequence: null }];
  expect((await payOnce.pay(ORDER)).status).toBe("PAID");
});

test("a second order waits for the first", async () => {
  const payOnce = open();
  const results = await Promise.all([payOnce.pay(ORDER), payOnce.pay(SECOND)]);
  expect(results.map((r) => r.status)).toEqual(["PAID", "PAID"]);
  expect(net.paid().map((p) => p.memo)).toEqual([memoOf(ORDER.orderId), memoOf(SECOND.orderId)]);
});

test("throws AccountBusyError when the first order stays unresolved", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 36_000 });
  expect((await payOnce.pay(ORDER, { waitMs: 0 })).status).toBe("PENDING");
  await expect(payOnce.pay(SECOND, { waitMs: 20 })).rejects.toThrow(AccountBusyError);
  expect(await payOnce.status(SECOND.orderId)).toBeNull();
});

test("returns PENDING when the wait ends, and settles on the next call", async () => {
  net.fault = "drop-response";
  const payOnce = open();
  const pending = await payOnce.pay(ORDER, { waitMs: 0 });
  expect(pending).toEqual({ status: "PENDING", hash: net.sent[0], expiresAt: expect.any(Number) });
  expect(await payOnce.pay(ORDER)).toMatchObject({ status: "PAID", hash: net.sent[0] });
});

test("a short wait is not held back by a longer one", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 36_000 });
  const long = payOnce.pay(ORDER, { waitMs: 60_000 });
  expect((await payOnce.pay(ORDER, { waitMs: 10 })).status).toBe("PENDING");
  net.fault = "pass";
  expect((await long).status).toBe("PAID");
});

test("being offline is PENDING, never a failure", async () => {
  net.fault = "offline";
  const payOnce = open({ timeoutSeconds: 20, maxAttempts: 1 });
  expect(await payOnce.pay(ORDER, { waitMs: 20 })).toEqual({ status: "PENDING", hash: null, expiresAt: null });

  net.fault = "drop-request";
  expect(await payOnce.pay(ORDER, { waitMs: 0 })).toMatchObject({ status: "PENDING", hash: net.sent[0] });
  net.fault = "offline";
  await ledgerTime(40); // The transaction has expired, but nobody can prove it yet.
  expect((await payOnce.pay(ORDER, { waitMs: 20 })).status).toBe("PENDING");
  expect((await payOnce.status(ORDER.orderId))?.status).toBe("PENDING");
});

test.each([
  ["before saving", "offline"],
  ["after saving, before the network got it", "drop-request"],
  ["after the network got it", "drop-response"],
] as const)("recovers from a crash %s", async (_moment, fault) => {
  net.fault = fault;
  const crashed = open({ timeoutSeconds: 3_600 });
  await crashed.pay(ORDER, { waitMs: 0 });
  crashed.close();
  net.fault = "pass";

  const restarted = open();
  expect((await restarted.recover()).map((r) => r.status)).toEqual(["PAID"]);
  expect(await restarted.recover()).toEqual([]);
  expect(net.paid()).toHaveLength(1);
  expect(new Set(net.sent).size).toBe(1);
});

test("status never sends, and notices a payment that arrived", async () => {
  net.fault = "drop-response";
  const payOnce = open();
  expect(await payOnce.status(ORDER.orderId)).toBeNull();
  await payOnce.pay(ORDER, { waitMs: 0 });
  payOnce.close();

  const reader = open();
  const sends = net.sent.length;
  await eventually(async () => expect((await reader.status(ORDER.orderId))?.status).toBe("PAID"));
  expect(net.sent).toHaveLength(sends);
});

test("status leaves an expired order open for pay to retry", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 20 });
  await payOnce.pay(ORDER, { waitMs: 0 });
  payOnce.close();
  await ledgerTime(40);
  net.fault = "pass";

  const restarted = open();
  expect((await restarted.status(ORDER.orderId))?.status).toBe("PENDING");
  expect((await restarted.pay(ORDER)).status).toBe("PAID");
});

test("a payment the network rejected is final and keeps its reason", async () => {
  net.failure = NO_TRUST;
  const payOnce = open();
  const failed = { status: "FAILED", hash: expect.any(String), resultCode: "paymentNoTrust" };
  expect(await payOnce.pay(ORDER)).toEqual(failed);
  net.failure = null;
  expect(await payOnce.pay(ORDER)).toEqual(failed);
  expect(net.paid()).toHaveLength(0);
});

test("does not reuse a sequence read from a replica that missed the last payment", async () => {
  const payOnce = open();
  await payOnce.pay(ORDER);
  const paidAt = net.paid()[0]?.ledger ?? 0;
  net.staleReads = [{ ledger: paidAt - 1, sequence: START_SEQUENCE }];
  expect((await payOnce.pay(SECOND)).status).toBe("PAID");
});

test("a paying account that does not exist is an error, and nothing is lost", async () => {
  net.sequences.clear();
  const payOnce = open();
  await expect(payOnce.pay(ORDER)).rejects.toThrow(AccountNotFoundError);
  net.sequences.set(ACCOUNT, START_SEQUENCE);
  expect((await payOnce.pay(ORDER)).status).toBe("PAID");
});

test("an account that disappears after sending is UNKNOWN and never resent", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 3_600 });
  await payOnce.pay(ORDER, { waitMs: 0 });
  net.sequences.clear();
  expect(await payOnce.pay(ORDER)).toEqual({ status: "UNKNOWN", reason: "account_missing" });

  net.sequences.set(ACCOUNT, START_SEQUENCE);
  net.fault = "pass";
  const sends = net.sent.length;
  expect((await payOnce.pay(ORDER)).status).toBe("UNKNOWN");
  expect(net.sent).toHaveLength(sends);
});

test("close stops pending work and rejects new calls", async () => {
  net.fault = "drop-request";
  const payOnce = open({ timeoutSeconds: 3_600 });
  const rejected = expect(payOnce.pay(ORDER)).rejects.toThrow(/closed/);
  await eventually(() => expect(net.sent.length).toBeGreaterThan(0));
  payOnce.close();
  await rejected;
  await expect(payOnce.pay(ORDER)).rejects.toThrow(/closed/);
  await expect(payOnce.status(ORDER.orderId)).rejects.toThrow(/closed/);
});

test("validates its configuration without revealing the key", () => {
  const typo = `${signer.secret().slice(0, -1)}!`;
  expect(() => open({ secretKey: typo })).toThrow(/^secretKey is not a valid/);
  expect(() => open({ dbPath: ":memory:" })).toThrow(/dbPath/);
  expect(() => open({ timeoutSeconds: 19 })).toThrow(/timeoutSeconds.*20/);
  expect(() => open({ maxAttempts: 1.5 })).toThrow(/maxAttempts/);
  expect(() => open({ rpcUrl: "http://example.com" })).toThrow(/https/);
  expect(() => open({ horizonUrl: "http://example.com" })).toThrow(/https/);
  expect(inspect(open(), { depth: 9, showHidden: true })).not.toContain(signer.secret());
});

test("validates waitMs", async () => {
  await expect(open().pay(ORDER, { waitMs: -1 })).rejects.toThrow(/waitMs/);
});
