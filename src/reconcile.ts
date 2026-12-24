import { Keypair, type rpc, xdr } from "@stellar/stellar-sdk";
import { resultCode } from "./transaction.js";

const HORIZON_TIMEOUT_MS = 10_000;

export type Verdict =
  | { status: "PAID"; hash: string; ledger: number }
  | { status: "FAILED"; hash: string; ledger: number; resultCode: string }
  | { status: "PENDING" }
  | { status: "NOT_INCLUDED"; reason: "expired" | "sequence_taken"; ledger: number }
  | { status: "UNKNOWN"; reason: "history_gap" | "account_missing" };

export type FinalVerdict = Exclude<Verdict, { status: "PENDING" }>;

export interface Reservation {
  /** G... address that pays. */
  account: string;
  /** Shared by every attempt. */
  sequence: bigint;
  /** Every transaction signed with that sequence. */
  attempts: { hash: string; maxTime: number }[];
  /** Unix seconds, stored before the first send. */
  firstSentAt: number;
}

export interface Horizon {
  url: string;
  networkPassphrase: string;
}

type EntryReader = Pick<rpc.Server, "getLedgerEntries">;
type LedgerReader = EntryReader & Pick<rpc.Server, "getTransaction">;

/** Current sequence of an account, or null if it does not exist, and the ledger it was read at. */
export async function readSequence(
  server: EntryReader,
  account: string,
): Promise<{ ledger: number; sequence: bigint | null }> {
  const accountId = Keypair.fromPublicKey(account).xdrAccountId();
  const found = await server.getLedgerEntries(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })));
  const entry = found.entries[0]?.val;
  if (!entry) return { ledger: found.latestLedger, sequence: null };
  if (entry.type !== "account") throw new Error(`RPC returned a ledger entry of type ${entry.type}`);
  return { ledger: found.latestLedger, sequence: entry.account.seqNum };
}

/**
 * Finds out what happened to an order's transactions. Network errors are thrown
 * so that the caller retries; they never become a verdict.
 * The order of the steps is what makes each conclusion valid.
 */
export async function reconcile(server: LedgerReader, horizon: Horizon, r: Reservation): Promise<Verdict> {
  if (r.attempts.length === 0) throw new Error("reconcile needs at least one attempt");

  // 1. Does RPC know any of our hashes?
  let seenLedger = 0;
  let seenCloseTime = 0;
  for (const { hash } of r.attempts) {
    const tx = await server.getTransaction(hash);
    if (tx.status === "SUCCESS") return { status: "PAID", hash, ledger: tx.ledger };
    if (tx.status === "FAILED") {
      return { status: "FAILED", hash, ledger: tx.ledger, resultCode: resultCode(tx.resultXdr) };
    }
    if (tx.latestLedger > seenLedger) {
      seenLedger = tx.latestLedger;
      seenCloseTime = Number(tx.latestLedgerCloseTime); // RPC sends a string.
    }
  }

  // 2. Current sequence, read at the ledger seen above or a later one.
  const { ledger, sequence } = await readSequence(server, r.account);
  if (ledger < seenLedger) return { status: "PENDING" }; // Lagging replica.
  if (sequence === null) return { status: "UNKNOWN", reason: "account_missing" };

  // 3. Sequence still free: nothing was included. Once all expired, nothing can be.
  if (sequence < r.sequence) {
    const lastMaxTime = Math.max(...r.attempts.map((a) => a.maxTime));
    return seenCloseTime > lastMaxTime ? { status: "NOT_INCLUDED", reason: "expired", ledger } : { status: "PENDING" };
  }

  // 4. Sequence used: by one of ours? Check that Horizon has that ledger BEFORE searching.
  const root = required(await getHorizon(`${horizon.url}/`));
  // A Horizon of another network would never find our transactions.
  if (root.network_passphrase !== horizon.networkPassphrase) throw new Error("Horizon is on a different network");
  if (numberField(root, "history_latest_ledger") < ledger) return { status: "PENDING" };
  for (const { hash } of r.attempts) {
    const tx = await getHorizon(`${horizon.url}/transactions/${hash}`);
    if (tx) return horizonVerdict(hash, tx);
  }

  // 5. None of ours. That is proof only if Horizon's history starts before the first send.
  const elder = await getHorizon(`${horizon.url}/ledgers/${numberField(root, "history_elder_ledger")}`);
  if (!elder) return { status: "UNKNOWN", reason: "history_gap" };
  const elderClosedAt = Date.parse(String(elder.closed_at)) / 1000;
  if (Number.isNaN(elderClosedAt)) throw new Error("Horizon returned an unreadable closed_at");
  return elderClosedAt < r.firstSentAt
    ? { status: "NOT_INCLUDED", reason: "sequence_taken", ledger }
    : { status: "UNKNOWN", reason: "history_gap" };
}

type Json = Record<string, unknown>;

function horizonVerdict(hash: string, tx: Json): Verdict {
  const ledger = numberField(tx, "ledger");
  if (tx.successful === true) return { status: "PAID", hash, ledger };
  if (tx.successful !== false || typeof tx.result_xdr !== "string") {
    throw new Error("Horizon returned an unreadable transaction");
  }
  const result = xdr.TransactionResult.fromXDR(tx.result_xdr, "base64");
  return { status: "FAILED", hash, ledger, resultCode: resultCode(result) };
}

/** Returns null for 404, which is a valid answer. Anything else but 200 is an error. */
async function getHorizon(url: string): Promise<Json | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`Horizon responded ${res.status}`);
  return (await res.json()) as Json;
}

function required(body: Json | null): Json {
  if (!body) throw new Error("Horizon root was not found");
  return body;
}

function numberField(body: Json, field: string): number {
  const value = body[field];
  if (typeof value !== "number") throw new Error(`Horizon returned an unreadable ${field}`);
  return value;
}
