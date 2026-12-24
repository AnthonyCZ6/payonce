import { Networks, type Transaction, type xdr } from "@stellar/stellar-sdk";

export const HORIZON = "https://horizon.test";
const LEDGER_MS = 4;
const LEDGER_SECONDS = 5;
const START = 1_800_000_000;

export type Fault = "pass" | "drop-response" | "drop-request" | "try-again" | "offline";

interface Included {
  hash: string;
  account: string;
  sequence: bigint;
  ledger: number;
  memo: string;
  failure: xdr.TransactionResult | null;
}

/** In-memory Stellar network with the rules payOnce relies on. Ledgers close every few milliseconds. */
export class SimNetwork {
  ledger = 1_000;
  closeTime = START;
  fault: Fault = "pass";
  /** When set, included payments fail with this result. */
  failure: xdr.TransactionResult | null = null;
  /** Answers for the next account reads, before the live value. */
  staleReads: { ledger: number; sequence: bigint | null }[] = [];
  /** RPC no longer keeps transactions, so only Horizon can find them. */
  rpcForgets = false;
  /** Horizon's first ledger closed after every payment. */
  horizonHistoryGap = false;
  /** Number of transaction lookups that hit a lagging Horizon replica. */
  horizonMisses = 0;
  /** Called with each hash as it reaches the network. */
  onSend: (hash: string) => void = () => {};
  readonly sequences = new Map<string, bigint>();
  readonly included: Included[] = [];
  /** Hash of every transaction that a client tried to send. */
  readonly sent: string[] = [];
  readonly #pool = new Map<string, Transaction>();
  readonly #timer = setInterval(() => this.#closeLedger(), LEDGER_MS);

  stop(): void {
    clearInterval(this.#timer);
  }

  /** Payments that moved money. */
  paid(): Included[] {
    return this.included.filter((tx) => tx.failure === null);
  }

  /** Another system uses the account's next sequence. */
  foreignTransaction(account: string): void {
    this.sequences.set(account, this.#sequence(account) + 1n);
  }

  readonly server = {
    getLatestLedger: async () => {
      await this.#connect();
      return { sequence: this.ledger, closeTime: `${this.closeTime}` };
    },
    getLedgerEntries: async (key: xdr.LedgerKey) => {
      await this.#connect();
      const stale = this.staleReads.shift();
      if (stale) return entries(stale.ledger, stale.sequence ?? undefined);
      if (key.type !== "account") throw new Error("unexpected key");
      const [account] = [...this.sequences.keys()]; // One paying account per simulation.
      return entries(this.ledger, account === undefined ? undefined : this.sequences.get(account));
    },
    getTransaction: async (hash: string) => {
      await this.#connect();
      const tx = this.rpcForgets ? undefined : this.included.find((t) => t.hash === hash);
      const latest = { latestLedger: this.ledger, latestLedgerCloseTime: `${this.closeTime}` };
      if (!tx) return { status: "NOT_FOUND", ...latest };
      return tx.failure
        ? { status: "FAILED", ledger: tx.ledger, resultXdr: tx.failure, ...latest }
        : { status: "SUCCESS", ledger: tx.ledger, ...latest };
    },
    sendTransaction: async (tx: Transaction) => {
      const hash = hashOf(tx);
      this.sent.push(hash);
      this.onSend(hash);
      await this.#connect();
      if (this.fault === "drop-request") throw new Error("request dropped");
      if (this.fault === "try-again") return { status: "TRY_AGAIN_LATER", hash };
      const answer = this.#submit(tx, hash);
      if (this.fault === "drop-response") throw new Error("response dropped");
      return answer;
    },
  };

  readonly fetch = async (url: string): Promise<Response> => {
    await this.#connect();
    const path = url.slice(HORIZON.length);
    if (path === "/") {
      return Response.json({
        network_passphrase: Networks.TESTNET,
        history_latest_ledger: this.ledger,
        history_elder_ledger: 2,
      });
    }
    if (path === "/ledgers/2") {
      const closedAt = this.horizonHistoryGap ? this.closeTime : START - 1_000;
      return Response.json({ closed_at: new Date(closedAt * 1_000).toISOString() });
    }
    const tx = this.included.find((t) => path === `/transactions/${t.hash}`);
    if (!tx || this.horizonMisses-- > 0) return Response.json({}, { status: 404 });
    return Response.json({
      successful: tx.failure === null,
      ledger: tx.ledger,
      result_xdr: tx.failure?.toXDR("base64"),
    });
  };

  async #connect(): Promise<void> {
    await Promise.resolve();
    if (this.fault === "offline") throw new Error("offline");
  }

  #submit(tx: Transaction, hash: string) {
    const error = (type: string) => ({ status: "ERROR", hash, errorResult: { result: { type } } });
    const waiting = this.#pool.get(tx.source);
    if (waiting) return { status: hashOf(waiting) === hash ? "DUPLICATE" : "TRY_AGAIN_LATER", hash };
    if (this.closeTime > Number(tx.timeBounds?.maxTime)) return error("txTooLate");
    if (BigInt(tx.sequence) !== this.#sequence(tx.source) + 1n) return error("txBadSeq");
    this.#pool.set(tx.source, tx);
    return { status: "PENDING", hash };
  }

  #closeLedger(): void {
    this.ledger += 1;
    this.closeTime += LEDGER_SECONDS;
    for (const [account, tx] of this.#pool) {
      const sequence = BigInt(tx.sequence);
      if (this.closeTime <= Number(tx.timeBounds?.maxTime) && sequence === this.#sequence(account) + 1n) {
        this.sequences.set(account, sequence);
        const memo = Buffer.from((tx.memo.value ?? "") as Uint8Array).toString("hex");
        this.included.push({ hash: hashOf(tx), account, sequence, ledger: this.ledger, memo, failure: this.failure });
      }
    }
    this.#pool.clear();
  }

  #sequence(account: string): bigint {
    const sequence = this.sequences.get(account);
    if (sequence === undefined) throw new Error("unknown account");
    return sequence;
  }
}

function hashOf(tx: Transaction): string {
  return Buffer.from(tx.hash()).toString("hex");
}

function entries(latestLedger: number, seqNum: bigint | undefined) {
  return { latestLedger, entries: seqNum === undefined ? [] : [{ val: { type: "account", account: { seqNum } } }] };
}
