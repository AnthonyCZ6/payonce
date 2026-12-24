/**
 * Testnet experiment: can two different transactions with the same account and
 * sequence number both be included? Payments are counted by reading Horizon.
 * All cases run concurrently, each with its own throwaway account.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";

const RPC_URL = "https://soroban-testnet.stellar.org";
const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const ROUNDS = 2;
const POLL_MS = 2_000;
const DEADLINE_MS = 120_000;
const FEE_STROOPS = "10000";
const LONG_VALIDITY_S = 90;
const SHORT_VALIDITY_S = 6;

const server = new rpc.Server(RPC_URL);

interface Signed {
  label: string;
  hash: string;
  amount: string;
  maxTime: number;
  tx: Transaction;
  outcomes: string[];
}

interface CaseContext {
  signer: Keypair;
  sequence: string;
  sign(label: string, amount: string, validitySeconds: number): Promise<Signed>;
}

/** Repeats until `fn` returns a value. Network errors are retried, never read as a result. */
async function until<T>(what: string, fn: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + DEADLINE_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`Timed out: ${what}`, { cause: lastError });
}

async function getJson(url: string): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (res.status !== 200 && res.status !== 404) throw new Error(`HTTP ${res.status} from ${url}`);
  return { status: res.status, body: await res.json() };
}

async function fund(publicKey: string): Promise<void> {
  await until("funding account", async () => {
    // A lost Friendbot response may still have funded the account, so check first.
    const account = await getJson(`${HORIZON_URL}/accounts/${publicKey}`);
    if (account.status === 200) return true;
    await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`, { signal: AbortSignal.timeout(20_000) });
    return undefined;
  });
}

async function openCase(destination: string): Promise<CaseContext> {
  const signer = Keypair.random();
  await fund(signer.publicKey());
  const account = await until("reading account", () => server.getAccount(signer.publicKey()));
  const current = account.sequenceNumber();

  return {
    signer,
    sequence: (BigInt(current) + 1n).toString(),
    async sign(label, amount, validitySeconds) {
      const ledger = await until("latest ledger", () => server.getLatestLedger());
      const maxTime = Number(ledger.closeTime) + validitySeconds;
      // A fresh Account each time, so every transaction gets the same sequence.
      const tx = new TransactionBuilder(new Account(signer.publicKey(), current), {
        fee: FEE_STROOPS,
        networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: 0, maxTime },
      })
        .addOperation(Operation.payment({ destination, asset: Asset.native(), amount }))
        .build();
      tx.sign(signer);
      return { label, hash: Buffer.from(tx.hash()).toString("hex"), amount, maxTime, tx, outcomes: [] };
    },
  };
}

/** Sends the same signed transaction, retrying only when the connection fails. */
async function send(signed: Signed, moment: string): Promise<string> {
  const res = await until(`sending ${signed.label}`, () => server.sendTransaction(signed.tx));
  const code = res.errorResult?.result.type;
  const outcome = code ? `${res.status} ${code}` : res.status;
  signed.outcomes.push(`${moment}: ${outcome}`);
  return outcome;
}

async function waitIncluded(signed: Signed): Promise<void> {
  await until(`inclusion of ${signed.label}`, async () => {
    const tx = await server.getTransaction(signed.hash);
    if (tx.status === "NOT_FOUND") {
      await server.sendTransaction(signed.tx); // Same signed transaction: safe to repeat.
      return undefined;
    }
    signed.outcomes.push(`final: ${tx.status} in ledger ${tx.ledger}`);
    return true;
  });
}

async function closeCase(name: string, ctx: CaseContext, winner: Signed, loser: Signed, checks: boolean[]) {
  // Horizon can only prove absence once it has ingested everything RPC has seen.
  const { sequence: target } = await until("latest ledger", () => server.getLatestLedger());
  await until("Horizon catching up", async () => {
    const { body } = await getJson(`${HORIZON_URL}/`);
    return body.history_latest_ledger > target ? true : undefined;
  });

  const account = ctx.signer.publicKey();
  const payments = await until("reading payments", () =>
    getJson(`${HORIZON_URL}/accounts/${account}/payments?limit=200&include_failed=true`),
  );
  const sent = payments.body._embedded.records.filter((p: any) => p.type === "payment" && p.from === account);

  const transactions = await Promise.all(
    [winner, loser].map(async ({ tx: _tx, ...rest }) => {
      const { status, body } = await until("reading transaction", () =>
        getJson(`${HORIZON_URL}/transactions/${rest.hash}`),
      );
      return { ...rest, horizon: status === 404 ? "not found" : body.successful ? "successful" : "failed" };
    }),
  );

  const passed =
    checks.every(Boolean) &&
    sent.length === 1 &&
    sent[0].transaction_hash === winner.hash &&
    transactions[0]?.horizon === "successful" &&
    transactions[1]?.horizon === "not found";
  return { name, account, sequence: ctx.sequence, transactions, paymentsOnNetwork: sent.length, passed };
}

/** A: both transactions are valid when sent; the first takes the sequence. */
async function bothValid(destination: string) {
  const ctx = await openCase(destination);
  const first = await ctx.sign("first", "1", LONG_VALIDITY_S);
  const second = await ctx.sign("second", "2", LONG_VALIDITY_S);

  await send(first, "sent");
  await send(second, "sent while first was in flight");
  await waitIncluded(first);
  const late = await send(second, "sent after first was included");

  return closeCase("A: two valid transactions", ctx, first, second, [late === "ERROR txBadSeq"]);
}

/** B: the first expires unsent, so its sequence is signed again. */
async function expiredThenReplaced(destination: string) {
  const ctx = await openCase(destination);
  const expired = await ctx.sign("expired", "1", SHORT_VALIDITY_S);
  await until("expiry", async () => {
    const { closeTime } = await server.getLatestLedger();
    return Number(closeTime) > expired.maxTime ? true : undefined;
  });
  const beforeReplacement = await send(expired, "sent after expiry, sequence still free");

  const replacement = await ctx.sign("replacement", "2", LONG_VALIDITY_S);
  await send(replacement, "sent");
  await waitIncluded(replacement);
  const afterReplacement = await send(expired, "sent after replacement was included");

  return closeCase("B: expired, then replaced", ctx, replacement, expired, [
    beforeReplacement === "ERROR txTooLate",
    afterReplacement.startsWith("ERROR "),
  ]);
}

const startedAt = new Date().toISOString();
const receiver = Keypair.random().publicKey();
await fund(receiver);

const cases = await Promise.all(
  Array.from({ length: ROUNDS }, () => [bothValid(receiver), expiredThenReplaced(receiver)]).flat(),
);

await mkdir("evidence", { recursive: true });
const file = `evidence/same-sequence-${startedAt.replace(/[:.]/g, "-")}.json`;
await writeFile(file, `${JSON.stringify({ startedAt, network: Networks.TESTNET, receiver, cases }, null, 2)}\n`);

console.log(JSON.stringify(cases, null, 2));
console.log(`Evidence: ${file}`);
if (!cases.every((c) => c.passed)) {
  console.error("At least one case did not behave as expected.");
  process.exitCode = 1;
}
