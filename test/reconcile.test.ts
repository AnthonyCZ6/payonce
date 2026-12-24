import { Keypair, Networks } from "@stellar/stellar-sdk";
import { afterEach, expect, test, vi } from "vitest";
import { reconcile, type Reservation } from "../src/reconcile.js";
import { NO_TRUST } from "./helpers.js";

const SEQUENCE = 9_223_372_036_854_775_001n;
const MAX_TIME = 1_798_000_060;
const HORIZON = "https://horizon.test";
const horizon = { url: HORIZON, networkPassphrase: Networks.TESTNET };

const reservation: Reservation = {
  account: Keypair.random().publicKey(),
  sequence: SEQUENCE,
  attempts: [
    { hash: "h1", maxTime: MAX_TIME - 60 },
    { hash: "h2", maxTime: MAX_TIME },
  ],
  firstSentAt: 1_797_999_940,
};

interface World {
  rpcTx: Record<string, object>;
  rpcLedger: number;
  closeTime: number;
  entriesLedger: number;
  current: bigint | null;
  horizonNetwork: string;
  horizonLedger: number;
  horizonTx: Record<string, object>;
  elderClosedAt: number | null;
}

/** By default the sequence was taken by a foreign transaction and everything is in sync. */
const world: World = {
  rpcTx: {},
  rpcLedger: 100,
  closeTime: MAX_TIME + 1,
  entriesLedger: 100,
  current: SEQUENCE,
  horizonNetwork: Networks.TESTNET,
  horizonLedger: 100,
  horizonTx: {},
  elderClosedAt: reservation.firstSentAt - 1,
};

function run(overrides: Partial<World> = {}, r = reservation) {
  const w = { ...world, ...overrides };
  const server = {
    getTransaction: async (hash: string) =>
      // The real RPC returns the close time as a string.
      w.rpcTx[hash] ?? { status: "NOT_FOUND", latestLedger: w.rpcLedger, latestLedgerCloseTime: `${w.closeTime}` },
    getLedgerEntries: async () => ({
      latestLedger: w.entriesLedger,
      entries: w.current === null ? [] : [{ val: { type: "account", account: { seqNum: w.current } } }],
    }),
  };
  vi.stubGlobal("fetch", async (url: string) => {
    const path = url.slice(HORIZON.length);
    const json = (body: object | undefined | null) => Response.json(body ?? {}, { status: body ? 200 : 404 });
    if (path === "/") return json({ network_passphrase: w.horizonNetwork, history_latest_ledger: w.horizonLedger, history_elder_ledger: 2 });
    if (path === "/ledgers/2") {
      return json(w.elderClosedAt === null ? null : { closed_at: new Date(w.elderClosedAt * 1000).toISOString() });
    }
    return json(w.horizonTx[path.replace("/transactions/", "")]);
  });
  return reconcile(server as never, horizon, r);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("PAID when RPC knows any attempt, including the first of two", async () => {
  expect(await run({ rpcTx: { h1: { status: "SUCCESS", ledger: 90 } } })).toEqual({
    status: "PAID",
    hash: "h1",
    ledger: 90,
  });
});

test("FAILED with its result code when RPC has the failed transaction", async () => {
  expect(await run({ rpcTx: { h2: { status: "FAILED", ledger: 91, resultXdr: NO_TRUST } } })).toEqual({
    status: "FAILED",
    hash: "h2",
    ledger: 91,
    resultCode: "paymentNoTrust",
  });
});

test("UNKNOWN when the account does not exist", async () => {
  expect(await run({ current: null })).toEqual({ status: "UNKNOWN", reason: "account_missing" });
});

test("expired only after the last deadline, by ledger time", async () => {
  const free = SEQUENCE - 1n;
  expect(await run({ current: free })).toEqual({ status: "NOT_INCLUDED", reason: "expired", ledger: 100 });
  expect(await run({ current: free, closeTime: MAX_TIME })).toEqual({ status: "PENDING" });
  expect(await run({ current: free, closeTime: MAX_TIME - 30 })).toEqual({ status: "PENDING" });
});

test("PENDING, not expired, when the sequence comes from a lagging replica", async () => {
  expect(await run({ current: SEQUENCE - 1n, entriesLedger: 99 })).toEqual({ status: "PENDING" });
});

test("PENDING, not sequence_taken, when Horizon lags", async () => {
  expect(await run({ horizonLedger: 99 })).toEqual({ status: "PENDING" });
});

test("finds in Horizon what RPC no longer keeps", async () => {
  expect(await run({ horizonTx: { h1: { successful: true, ledger: 50 } } })).toEqual({
    status: "PAID",
    hash: "h1",
    ledger: 50,
  });
  const result_xdr = NO_TRUST.toXDR("base64");
  expect(await run({ horizonTx: { h2: { successful: false, ledger: 51, result_xdr } } })).toEqual({
    status: "FAILED",
    hash: "h2",
    ledger: 51,
    resultCode: "paymentNoTrust",
  });
});

test("sequence_taken only when Horizon history covers the first send", async () => {
  expect(await run()).toEqual({ status: "NOT_INCLUDED", reason: "sequence_taken", ledger: 100 });
  const gap = { status: "UNKNOWN", reason: "history_gap" };
  expect(await run({ elderClosedAt: reservation.firstSentAt })).toEqual(gap);
  expect(await run({ elderClosedAt: null })).toEqual(gap);
});

test.each(["getTransaction", "getLedgerEntries"])("a network error in %s is thrown, never a verdict", async (method) => {
  const down = async () => {
    throw new Error("socket hang up");
  };
  const server = {
    getTransaction: async () => ({ status: "NOT_FOUND", latestLedger: 100, latestLedgerCloseTime: "0" }),
    getLedgerEntries: down,
    [method]: down,
  };
  await expect(reconcile(server as never, horizon, reservation)).rejects.toThrow("socket hang up");
});

test.each(["/", "/transactions/h1", "/transactions/h2", "/ledgers/2"])(
  "a failing or unreadable Horizon answer at %s is thrown, never a verdict",
  async (broken) => {
    for (const answer of [() => new Response("{}", { status: 429 }), () => Response.json({ unexpected: true })]) {
      const pending = run();
      const working = globalThis.fetch;
      vi.stubGlobal("fetch", (url: string) => (url === HORIZON + broken ? Promise.resolve(answer()) : working(url)));
      await expect(pending).rejects.toThrow(/Horizon/);
    }
  },
);

test("a Horizon of another network proves nothing", async () => {
  await expect(run({ horizonNetwork: Networks.PUBLIC })).rejects.toThrow(/different network/);
});

test("rejects a reservation without attempts", async () => {
  await expect(run({}, { ...reservation, attempts: [] })).rejects.toThrow(/at least one attempt/);
});
