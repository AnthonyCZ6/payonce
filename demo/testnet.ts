/** Testnet helpers shared by the demo and the sequence experiment. */
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const POLL_MS = 2_000;
const DEADLINE_MS = 120_000;

/** Direct connection, without the fault proxy. */
export const server = new rpc.Server(RPC_URL, { timeout: 10_000 });

/** Repeats until `fn` returns a value. Network errors are retried, never read as a result. */
export async function until<T>(what: string, fn: () => Promise<T | undefined>): Promise<T> {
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

export async function getJson(url: string): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (res.status !== 200 && res.status !== 404) throw new Error(`HTTP ${res.status} from ${url}`);
  return { status: res.status, body: await res.json() };
}

/** Creates a throwaway account funded by Friendbot. Its key lives only in memory. */
export async function fundedAccount(): Promise<Keypair> {
  const keypair = Keypair.random();
  await until("funding account", async () => {
    // A lost Friendbot response may still have funded the account, so check first.
    const account = await getJson(`${HORIZON_URL}/accounts/${keypair.publicKey()}`);
    if (account.status === 200) return true;
    await fetch(`${FRIENDBOT_URL}/?addr=${keypair.publicKey()}`, { signal: AbortSignal.timeout(20_000) });
    return undefined;
  });
  return keypair;
}

/** Waits until Horizon has every ledger that RPC has now: only then can it prove an absence. */
export async function horizonCaughtUp(): Promise<void> {
  const { sequence } = await until("latest ledger", () => server.getLatestLedger());
  await until("Horizon catching up", async () => {
    const { body } = await getJson(`${HORIZON_URL}/`);
    return body.history_latest_ledger > sequence ? true : undefined;
  });
}

export interface NetworkPayment {
  hash: string;
  amount: string;
  /** Hex for hash memos, text otherwise. */
  memo: string | null;
}

/** Successful payments sent by an account, read from the network. */
export async function paymentsFrom(account: string): Promise<NetworkPayment[]> {
  await horizonCaughtUp();
  const { body } = await until("reading payments", () =>
    getJson(`${HORIZON_URL}/accounts/${account}/payments?limit=200&join=transactions`),
  );
  return body._embedded.records
    .filter((p: any) => p.type === "payment" && p.from === account && p.transaction_successful)
    .map((p: any) => ({ hash: p.transaction_hash, amount: p.amount, memo: readMemo(p.transaction) }));
}

function readMemo(transaction: any): string | null {
  if (transaction.memo_type === "hash") return Buffer.from(transaction.memo, "base64").toString("hex");
  return transaction.memo ?? null;
}
