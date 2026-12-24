import { DatabaseSync } from "node:sqlite";
import { OrderConflictError } from "./errors.js";
import type { FinalVerdict } from "./reconcile.js";
import type { SignedPayment } from "./transaction.js";
import { intentHash, type ValidOrder } from "./validate.js";

const SCHEMA = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS orders (
  order_id      TEXT PRIMARY KEY,
  intent_hash   TEXT NOT NULL,
  account       TEXT NOT NULL,
  destination   TEXT NOT NULL,
  asset         TEXT NOT NULL,
  amount        TEXT NOT NULL,
  memo          TEXT,
  sequence      TEXT,
  status        TEXT NOT NULL CHECK (status IN ('OPEN','PAID','FAILED','NOT_INCLUDED','UNKNOWN')),
  reason        TEXT,
  result_code   TEXT,
  final_hash    TEXT,
  final_ledger  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
-- Only one active order per account.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_order ON orders(account) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS attempts (
  hash          TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(order_id),
  sequence      TEXT NOT NULL,
  xdr           TEXT NOT NULL,
  max_time      INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  sent_count    INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT
);
CREATE INDEX IF NOT EXISTS attempts_by_order ON attempts(order_id);
`;

const ORDER_COLUMNS = `order_id AS orderId, intent_hash AS intentHash, account, destination, asset, amount, memo,
  sequence, status, reason, result_code AS resultCode, final_hash AS finalHash, final_ledger AS finalLedger`;

const ATTEMPT_COLUMNS = `hash, order_id AS orderId, sequence, xdr, max_time AS maxTime, created_at AS createdAt,
  sent_count AS sentCount, last_error AS lastError`;

/** Attempts signed with the order's active sequence. */
const ACTIVE_ATTEMPTS = `(SELECT count(*) FROM attempts a
  WHERE a.order_id = orders.order_id AND a.sequence = orders.sequence)`;

export interface StoredOrder extends ValidOrder {
  intentHash: string;
  account: string;
  /** Active sequence, or null when none is reserved. */
  sequence: bigint | null;
  status: "OPEN" | FinalVerdict["status"];
  reason: string | null;
  resultCode: string | null;
  finalHash: string | null;
  /** Ledger that proved the result. Kept when the order is reopened. */
  finalLedger: number | null;
}

export interface NewAttempt extends SignedPayment {
  orderId: string;
  /** Unix seconds; the earliest moment at which it may have been sent. */
  createdAt: number;
}

export interface StoredAttempt extends NewAttempt {
  sentCount: number;
  lastError: string | null;
}

/** What a verdict was computed from. The order may have moved on since then. */
export interface VerdictBasis {
  sequence: bigint | null;
  attempts: number;
}

export type Claim = { kind: "claimed"; order: StoredOrder } | { kind: "busy"; openOrderId: string };

type Raw<T> = Omit<T, "sequence"> & { sequence: string | null };

/** Durable record of orders and signed transactions. Times are Unix seconds given by the caller. */
export class Store {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
  }

  /**
   * Creates the order, or reopens it if it was proven not included. Other existing
   * orders are returned as stored. "busy" means another order holds the account.
   */
  claim(account: string, order: ValidOrder, now: number): Claim {
    const hash = intentHash(account, order);
    return this.#transaction(() => {
      const existing = this.get(order.orderId);
      if (existing && existing.intentHash !== hash) throw new OrderConflictError(order.orderId);
      if (existing && existing.status !== "NOT_INCLUDED") return { kind: "claimed", order: existing };

      const [open] = this.openOrders(account);
      if (open) return { kind: "busy", openOrderId: open.orderId };

      if (existing) {
        this.#db
          .prepare("UPDATE orders SET status = 'OPEN', reason = NULL, updated_at = ? WHERE order_id = ?")
          .run(now, order.orderId);
      } else {
        this.#db
          .prepare(
            `INSERT INTO orders (order_id, intent_hash, account, destination, asset, amount, memo, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
          )
          .run(order.orderId, hash, account, order.destination, order.asset, order.amount, order.memo, now, now);
      }
      return { kind: "claimed", order: this.#require(order.orderId) };
    });
  }

  /** Reserves a sequence unless the order already has one. Returns the one in force, or null if it is not open. */
  reserveSequence(orderId: string, sequence: bigint, now: number): bigint | null {
    return this.#transaction(() => {
      this.#db
        .prepare(
          "UPDATE orders SET sequence = ?, updated_at = ? WHERE order_id = ? AND status = 'OPEN' AND sequence IS NULL",
        )
        .run(sequence.toString(), now, orderId);
      const order = this.#require(orderId);
      return order.status === "OPEN" ? order.sequence : null;
    });
  }

  /**
   * Saves a signed transaction; it is on disk when this returns true. Returns false,
   * and it must not be sent, if the order changed since the caller saw
   * `knownAttempts` attempts for its active sequence.
   */
  addAttempt(attempt: NewAttempt, knownAttempts: number): boolean {
    const { changes } = this.#db
      .prepare(
        `INSERT INTO attempts (hash, order_id, sequence, xdr, max_time, created_at)
         SELECT ?, order_id, sequence, ?, ?, ? FROM orders
         WHERE order_id = ? AND sequence = ? AND status = 'OPEN' AND ${ACTIVE_ATTEMPTS} = ?`,
      )
      .run(
        attempt.hash,
        attempt.xdr,
        attempt.maxTime,
        attempt.createdAt,
        attempt.orderId,
        attempt.sequence.toString(),
        knownAttempts,
      );
    return changes === 1;
  }

  recordSend(hash: string, error: string | null): void {
    this.#db
      .prepare("UPDATE attempts SET sent_count = sent_count + 1, last_error = ? WHERE hash = ?")
      .run(error, hash);
  }

  /**
   * Closes an open order. Returns false, changing nothing, if it is no longer open or
   * the verdict was not about its active sequence and every attempt signed with it.
   */
  finish(orderId: string, verdict: FinalVerdict, basis: VerdictBasis, now: number): boolean {
    const included = verdict.status === "PAID" || verdict.status === "FAILED";
    const { changes } = this.#db
      .prepare(
        `UPDATE orders SET status = ?, reason = ?, result_code = ?, final_hash = ?, final_ledger = ?,
           sequence = CASE WHEN ? THEN NULL ELSE sequence END, updated_at = ?
         WHERE order_id = ? AND status = 'OPEN' AND sequence IS ? AND ${ACTIVE_ATTEMPTS} = ?`,
      )
      .run(
        verdict.status,
        included ? null : verdict.reason,
        verdict.status === "FAILED" ? verdict.resultCode : null,
        included ? verdict.hash : null,
        verdict.status === "UNKNOWN" ? null : verdict.ledger,
        verdict.status === "NOT_INCLUDED" ? 1 : 0,
        now,
        orderId,
        basis.sequence?.toString() ?? null,
        basis.attempts,
      );
    return changes === 1;
  }

  get(orderId: string): StoredOrder | null {
    const row = this.#db.prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_id = ?`).get(orderId);
    return row ? toOrder(row) : null;
  }

  openOrders(account: string): StoredOrder[] {
    return this.#db
      .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE account = ? AND status = 'OPEN'`)
      .all(account)
      .map(toOrder);
  }

  /** Latest ledger that settled an order of the account. Older readings of its sequence are stale. */
  settledLedger(account: string): number {
    const row = this.#db.prepare("SELECT max(final_ledger) AS ledger FROM orders WHERE account = ?").get(account);
    return Number(row?.ledger ?? 0);
  }

  /** Error of the order's most recent send, if it failed. */
  lastError(orderId: string): string | null {
    const row = this.#db
      .prepare("SELECT last_error AS error FROM attempts WHERE order_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(orderId);
    return (row?.error as string | null | undefined) ?? null;
  }

  /** Oldest first. */
  attempts(orderId: string, sequence: bigint): StoredAttempt[] {
    return this.#db
      .prepare(`SELECT ${ATTEMPT_COLUMNS} FROM attempts WHERE order_id = ? AND sequence = ? ORDER BY rowid`)
      .all(orderId, sequence.toString())
      .map((row) => {
        const raw = row as unknown as Raw<StoredAttempt>;
        return { ...raw, sequence };
      });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #require(orderId: string): StoredOrder {
    const order = this.get(orderId);
    if (!order) throw new Error(`Order "${orderId}" does not exist`);
    return order;
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

function toOrder(row: unknown): StoredOrder {
  const raw = row as Raw<StoredOrder>;
  return { ...raw, sequence: raw.sequence === null ? null : BigInt(raw.sequence) };
}
