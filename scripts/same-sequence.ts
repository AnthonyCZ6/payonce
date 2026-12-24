/**
 * Testnet experiment: can two different transactions with the same account and
 * sequence number both be included? Payments are counted by reading Horizon.
 * All cases run concurrently, each with its own throwaway account.
 */
import { mkdir, writeFile } from "node:fs/promises";
import {
  Account,
  Asset,
  type Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import { fundedAccount, getJson, HORIZON_URL, horizonCaughtUp, server, until } from "../demo/testnet.js";

const ROUNDS = 2;
const FEE_STROOPS = "10000";
const LONG_VALIDITY_S = 90;
const SHORT_VALIDITY_S = 6;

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

async function openCase(destination: string): Promise<CaseContext> {
  const signer = await fundedAccount();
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

/** Waits until one of the transactions is included, and returns it. */
async function waitIncluded(...candidates: [Signed, ...Signed[]]): Promise<Signed> {
  const seen = () => candidates.map((c) => `${c.label} (${c.hash}): ${c.outcomes.join("; ")}`).join("\n");
  return until("inclusion", async () => {
    for (const signed of candidates) {
      const tx = await server.getTransaction(signed.hash);
      if (tx.status === "NOT_FOUND") continue;
      signed.outcomes.push(`final: ${tx.status} in ledger ${tx.ledger}`);
      return signed;
    }
    await server.sendTransaction(candidates[0].tx); // Same signed transaction: safe to repeat.
    return undefined;
  }).catch((cause: unknown) => {
    throw new Error(`Nothing was included.\n${seen()}`, { cause });
  });
}

async function closeCase(name: string, ctx: CaseContext, winner: Signed, loser: Signed, checks: boolean[]) {
  await horizonCaughtUp();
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

/** A: both transactions are valid when sent; whichever is included takes the sequence. */
async function bothValid(destination: string) {
  const ctx = await openCase(destination);
  const first = await ctx.sign("first", "1", LONG_VALIDITY_S);
  const second = await ctx.sign("second", "2", LONG_VALIDITY_S);

  await send(first, "sent");
  await send(second, "sent while first was in flight");
  const winner = await waitIncluded(first, second);
  const loser = winner === first ? second : first;
  const late = await send(loser, "sent after the other was included");

  return closeCase("A: two valid transactions", ctx, winner, loser, [late === "ERROR txBadSeq"]);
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
const receiver = (await fundedAccount()).publicKey();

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
