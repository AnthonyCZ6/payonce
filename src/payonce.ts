import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, rpc } from "@stellar/stellar-sdk";
import { AccountBusyError, AccountNotFoundError } from "./errors.js";
import { type Horizon, readSequence, reconcile } from "./reconcile.js";
import { Store, type StoredAttempt, type StoredOrder } from "./store.js";
import { parseSigned, signPayment } from "./transaction.js";
import { type PayOrder, validateOrder } from "./validate.js";

const DEFAULT_TIMEOUT_SECONDS = 60;
/** The network rejects transactions that could expire before the next ledgers close. */
const MIN_TIMEOUT_SECONDS = 20;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_WAIT_MS = 60_000;
const MAX_WAIT_MS = 2 ** 31 - 1; // Longest delay a timer accepts.
const REQUEST_TIMEOUT_MS = 10_000;
/** An accepted transaction is sent again this often, in case the network dropped it. */
const RESEND_MS = 10_000;

export interface PayOnceConfig {
  /** Secret key of a DEDICATED account: nothing else may send transactions from it. */
  secretKey: string;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  /** Persistent SQLite file. Losing it, or using two, breaks the guarantee. */
  dbPath: string;
  /** Validity of each transaction. At least 20; defaults to 60. */
  timeoutSeconds?: number;
  /** Transactions signed at most per call. Defaults to 3. */
  maxAttempts?: number;
}

export type PayResult =
  /** The payment is in a ledger. */
  | { status: "PAID"; hash: string; ledger: number }
  /** Included but rejected by the network: no money moved. Fix it and use a new orderId. */
  | { status: "FAILED"; hash: string; resultCode: string }
  /** Not settled yet: call again with the same orderId. `hash` is null if nothing was signed. */
  | { status: "PENDING"; hash: string | null; expiresAt: number | null }
  /** Proven: it did not and will not enter. The same orderId may be paid again. */
  | { status: "NOT_INCLUDED"; reason: "expired" | "sequence_taken"; lastError?: string }
  /** Cannot be proven. Do NOT pay again; a person must review it. */
  | { status: "UNKNOWN"; reason: "history_gap" | "account_missing" };

/** Replaceable parts, for tests only. */
export interface Internals {
  server: Pick<rpc.Server, "getLatestLedger" | "getLedgerEntries" | "getTransaction" | "sendTransaction">;
  pollMs: number;
  /** Public servers have replicas that lag: an absence must hold for this long to be accepted. */
  absenceConfirmMs: number;
}

/** Work in progress on an order, shared by every concurrent call. */
interface Run {
  deadline: number;
  firstStep: Promise<void>;
  result: Promise<PayResult>;
}

interface RunState {
  signed: number;
  lastSend: { hash: string; at: number; accepted: boolean } | null;
}

/** A request failed or its answer was unusable. It says nothing about the payment. */
class NetworkError extends Error {}

export class PayOnce {
  readonly #signer: Keypair;
  readonly #account: string;
  readonly #networkPassphrase: string;
  readonly #horizon: Horizon;
  readonly #timeoutSeconds: number;
  readonly #maxAttempts: number;
  readonly #internals: Internals;
  readonly #store: Store;
  readonly #runs = new Map<string, Run>();
  /** Conclusions that rest on not finding something, waiting to be confirmed by a later reading. */
  readonly #absences = new Map<string, { basis: string; since: number }>();
  readonly #closing = new AbortController();

  constructor(config: PayOnceConfig, internals: Partial<Internals> = {}) {
    this.#signer = parseSecret(config.secretKey);
    this.#account = this.#signer.publicKey();
    if (!config.networkPassphrase) throw new TypeError("networkPassphrase is required");
    this.#networkPassphrase = config.networkPassphrase;
    this.#timeoutSeconds = integerFrom(
      MIN_TIMEOUT_SECONDS,
      "timeoutSeconds",
      config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
    );
    this.#maxAttempts = integerFrom(1, "maxAttempts", config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.#horizon = {
      url: secureUrl("horizonUrl", config.horizonUrl).href.replace(/\/+$/, ""),
      networkPassphrase: config.networkPassphrase,
    };
    const rpcUrl = secureUrl("rpcUrl", config.rpcUrl);
    if (!config.dbPath || config.dbPath === ":memory:") throw new TypeError("dbPath must be a persistent file");
    this.#internals = {
      server: new rpc.Server(rpcUrl.href, { allowHttp: rpcUrl.protocol === "http:", timeout: REQUEST_TIMEOUT_MS }),
      pollMs: 2_000,
      absenceConfirmMs: 10_000,
      ...internals,
    };
    this.#store = new Store(config.dbPath);
  }

  /**
   * Pays an order at most once, however many times it is called with the same orderId.
   * Waits up to `waitMs` (60 seconds by default) for the payment to settle. It always
   * completes one round of requests first, so slow servers can make it take longer.
   */
  async pay(order: PayOrder, { waitMs = DEFAULT_WAIT_MS }: { waitMs?: number } = {}): Promise<PayResult> {
    this.#assertOpen();
    if (!(waitMs >= 0 && waitMs <= MAX_WAIT_MS)) throw new TypeError(`waitMs must be between 0 and ${MAX_WAIT_MS}`);
    const valid = validateOrder(order);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const claim = this.#store.claim(this.#account, valid, unixNow());
      if (claim.kind === "claimed") {
        return claim.order.status === "OPEN" ? this.#follow(valid.orderId, deadline) : this.#result(valid.orderId);
      }
      // One order at a time per account: settle the one in progress first.
      const other = await this.#follow(claim.openOrderId, deadline);
      if (other.status === "PENDING") throw new AccountBusyError(this.#account);
    }
  }

  /** Looks an order up. Never sends anything. Returns null if the order does not exist. */
  async status(orderId: string): Promise<PayResult | null> {
    this.#assertOpen();
    const order = this.#store.get(orderId);
    if (!order) return null;
    const attempts = this.#activeAttempts(order);
    if (order.status === "OPEN" && attempts.length > 0) {
      try {
        const verdict = await this.#reconcile(order, attempts);
        // Only facts that cannot change. The rest is left to pay(), which confirms it or retries.
        if (verdict.status === "PAID" || verdict.status === "FAILED") {
          this.#store.finish(orderId, verdict, { sequence: order.sequence, attempts: attempts.length }, unixNow());
        }
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
      }
    }
    return this.#result(orderId);
  }

  /** Resumes unfinished orders. Call it when the server starts. */
  async recover(): Promise<PayResult[]> {
    this.#assertOpen();
    const deadline = Date.now() + DEFAULT_WAIT_MS;
    const open = this.#store.openOrders(this.#account);
    return Promise.all(open.map(({ orderId }) => this.#follow(orderId, deadline)));
  }

  /** Stops waiting and closes the database. Pending orders can be resumed later. */
  close(): void {
    this.#closing.abort();
    this.#store.close();
  }

  /** Works on an open order until it settles or the deadline passes, and at least once. */
  async #follow(orderId: string, deadline: number): Promise<PayResult> {
    const run = this.#join(orderId, deadline);
    const timer = new AbortController();
    try {
      await run.firstStep;
      const timedOut = sleep(Math.max(0, deadline - Date.now()), undefined, { signal: timer.signal });
      return await Promise.race([run.result, timedOut.then(() => this.#result(orderId))]);
    } finally {
      timer.abort();
    }
  }

  #join(orderId: string, deadline: number): Run {
    const current = this.#runs.get(orderId);
    if (current) {
      current.deadline = Math.max(current.deadline, deadline);
      return current;
    }
    const first = Promise.withResolvers<void>();
    // Registered before it starts, because it removes itself when it ends.
    const run = { deadline, firstStep: first.promise } as Run;
    this.#runs.set(orderId, run);
    run.result = this.#drive(orderId, run, first.resolve);
    // Every caller may have stopped waiting by the time it fails.
    run.result.catch(() => {});
    return run;
  }

  async #drive(orderId: string, run: Run, firstStepDone: () => void): Promise<PayResult> {
    const state: RunState = { signed: 0, lastSend: null };
    try {
      for (;;) {
        const order = this.#store.get(orderId);
        if (order?.status !== "OPEN") {
          this.#absences.delete(orderId);
          return this.#result(orderId);
        }
        try {
          await this.#step(order, state);
        } catch (error) {
          if (!(error instanceof NetworkError)) throw error;
        }
        firstStepDone();
        if (this.#store.get(orderId)?.status !== "OPEN") continue;
        const remaining = run.deadline - Date.now();
        if (remaining <= 0) return this.#result(orderId);
        await this.#pause(Math.min(this.#internals.pollMs, remaining));
      }
    } finally {
      // Same tick as the decision to stop, so that no caller joins a finished run.
      this.#runs.delete(orderId);
      firstStepDone();
    }
  }

  /** Moves an open order one step forward. Any NetworkError leaves it as it was, to be retried. */
  async #step(order: StoredOrder, state: RunState): Promise<void> {
    if (order.sequence === null) {
      const sequence = await this.#reserveSequence(order.orderId);
      if (sequence === null) return;
      order = { ...order, sequence };
    }
    const attempts = this.#activeAttempts(order);
    const last = attempts.at(-1);
    if (!last) return this.#signAndSend(order, attempts, state);

    const verdict = await this.#reconcile(order, attempts);
    const basis = { sequence: order.sequence, attempts: attempts.length };
    const reason = "reason" in verdict ? verdict.reason : null;
    const absent = reason !== null && reason !== "expired";
    if (!absent) this.#absences.delete(order.orderId);

    if (verdict.status === "PENDING") {
      if (needsSend(last, state)) await this.#send(last, state);
      return;
    }
    if (reason === "expired" && state.signed < this.#maxAttempts) {
      return this.#signAndSend(order, attempts, state);
    }
    if (absent && !this.#confirmAbsence(order.orderId, `${reason} ${basis.sequence} ${basis.attempts}`)) return;

    const closed = this.#store.finish(order.orderId, verdict, basis, unixNow());
    if (closed && reason === "sequence_taken") {
      process.emitWarning(`Another system used a sequence of ${this.#account}. payOnce needs a dedicated account.`, {
        code: "PAYONCE_SHARED_ACCOUNT",
      });
    }
  }

  async #reserveSequence(orderId: string): Promise<bigint | null> {
    const { ledger, sequence } = await this.#request(() => readSequence(this.#internals.server, this.#account));
    if (ledger < this.#store.settledLedger(this.#account)) throw new NetworkError("RPC replica is behind");
    if (sequence === null) throw new AccountNotFoundError(this.#account);
    return this.#store.reserveSequence(orderId, sequence + 1n, unixNow());
  }

  /** Only call it with no attempts, or once all of them are proven expired. */
  async #signAndSend(order: StoredOrder, attempts: StoredAttempt[], state: RunState): Promise<void> {
    if (order.sequence === null) throw new Error("A sequence must be reserved before signing");
    const { closeTime } = await this.#request(() => this.#internals.server.getLatestLedger());
    const createdAt = Number(closeTime);
    const maxTime = createdAt + this.#timeoutSeconds;
    const last = attempts.at(-1);
    if (!(createdAt > 0) || (last && maxTime <= last.maxTime)) throw new NetworkError("RPC replica is behind");

    const signed = signPayment({
      signer: this.#signer,
      networkPassphrase: this.#networkPassphrase,
      sequence: order.sequence,
      maxTime,
      order,
    });
    const saved = this.#store.addAttempt({ ...signed, orderId: order.orderId, createdAt }, attempts.length);
    if (!saved) return; // Another process moved first. Start over from what it stored.
    state.signed += 1;
    await this.#send(signed, state);
  }

  /** Sends a stored transaction. Its answer never settles anything: only reconcile() does. */
  async #send({ hash, xdr }: Pick<StoredAttempt, "hash" | "xdr">, state: RunState): Promise<void> {
    const tx = parseSigned(xdr, this.#networkPassphrase);
    let error: string | null;
    try {
      const answer = await this.#request(() => this.#internals.server.sendTransaction(tx));
      const accepted = answer.status === "PENDING" || answer.status === "DUPLICATE";
      const code = answer.errorResult?.result.type;
      error = accepted ? null : code ? `${answer.status} ${code}` : answer.status;
    } catch (cause) {
      if (!(cause instanceof NetworkError)) throw cause;
      error = cause.message;
    }
    this.#store.recordSend(hash, error);
    state.lastSend = { hash, at: Date.now(), accepted: error === null };
  }

  #reconcile(order: StoredOrder, attempts: StoredAttempt[]) {
    const { sequence } = order;
    if (sequence === null) throw new Error("A sequence must be reserved before reconciling");
    return this.#request(() =>
      reconcile(this.#internals.server, this.#horizon, {
        account: this.#account,
        sequence,
        attempts,
        firstSentAt: Math.min(...attempts.map((a) => a.createdAt)),
      }),
    );
  }

  /** True once the same absence, for the same transactions, has been seen for long enough. */
  #confirmAbsence(orderId: string, basis: string): boolean {
    const first = this.#absences.get(orderId);
    if (first?.basis === basis) return Date.now() - first.since >= this.#internals.absenceConfirmMs;
    this.#absences.set(orderId, { basis, since: Date.now() });
    return false;
  }

  #activeAttempts({ orderId, sequence }: StoredOrder): StoredAttempt[] {
    return sequence === null ? [] : this.#store.attempts(orderId, sequence);
  }

  /** The stored state of an order, as reported to the caller. */
  #result(orderId: string): PayResult {
    this.#assertOpen();
    const order = this.#store.get(orderId);
    if (!order) throw new Error(`Order "${orderId}" does not exist`);
    const { status, reason, finalHash: hash, finalLedger: ledger, resultCode } = order;

    if (status === "OPEN") {
      const last = this.#activeAttempts(order).at(-1);
      return { status: "PENDING", hash: last?.hash ?? null, expiresAt: last?.maxTime ?? null };
    }
    if (status === "PAID" && hash !== null && ledger !== null) return { status, hash, ledger };
    if (status === "FAILED" && hash !== null && resultCode !== null) return { status, hash, resultCode };
    if (status === "NOT_INCLUDED" && (reason === "expired" || reason === "sequence_taken")) {
      const lastError = this.#store.lastError(orderId);
      return lastError === null ? { status, reason } : { status, reason, lastError };
    }
    if (status === "UNKNOWN" && (reason === "history_gap" || reason === "account_missing")) return { status, reason };
    throw new Error(`Order "${orderId}" is stored inconsistently`);
  }

  /** Turns any failure of a network call into a NetworkError. */
  async #request<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (cause) {
      throw new NetworkError(cause instanceof Error ? cause.message : String(cause), { cause });
    } finally {
      this.#assertOpen(); // It may have been closed while waiting.
    }
  }

  async #pause(ms: number): Promise<void> {
    await sleep(ms, undefined, { signal: this.#closing.signal }).catch(() => {});
    this.#assertOpen();
  }

  #assertOpen(): void {
    if (this.#closing.signal.aborted) throw new Error("This PayOnce instance is closed");
  }
}

function needsSend(attempt: StoredAttempt, { lastSend }: RunState): boolean {
  if (lastSend?.hash !== attempt.hash || !lastSend.accepted) return true;
  return Date.now() - lastSend.at >= RESEND_MS;
}

function unixNow(): number {
  return Math.floor(Date.now() / 1_000);
}

function parseSecret(secretKey: string): Keypair {
  try {
    return Keypair.fromSecret(secretKey);
  } catch {
    // Neither the value nor the original error is included: they could reveal the key.
    throw new TypeError("secretKey is not a valid Stellar secret key");
  }
}

function integerFrom(min: number, name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError(`${name} must be an integer of at least ${min}`);
  return value;
}

function secureUrl(name: string, value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local)) {
    throw new TypeError(`${name} must be an https URL (http is allowed only for localhost)`);
  }
  return url;
}
