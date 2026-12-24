import { createHash } from "node:crypto";
import { Asset, StrKey } from "@stellar/stellar-sdk";

const STROOPS_PER_UNIT = 10_000_000n;
const MAX_STROOPS = 2n ** 63n - 1n;
const MAX_MEMO_BYTES = 28;

export interface PayOrder {
  /** Unique per order, chosen by the caller. */
  orderId: string;
  /** G... or M... address. */
  destination: string;
  /** Decimal string with at most 7 decimals. Never a number. */
  amount: string;
  /** Defaults to XLM. */
  asset?: { code: string; issuer: string };
  /** Text memo. Defaults to a hash memo with sha256(orderId). */
  memo?: string;
}

/** An order that passed validation, in the canonical form that is stored and hashed. */
export interface ValidOrder {
  orderId: string;
  destination: string;
  amount: string;
  /** "native" or "CODE:ISSUER". */
  asset: string;
  memo: string | null;
}

export function validateOrder(order: PayOrder): ValidOrder {
  if (typeof order.orderId !== "string" || order.orderId === "") {
    throw new TypeError("orderId must be a non-empty string");
  }
  return {
    orderId: order.orderId,
    destination: validDestination(order.destination),
    amount: canonicalAmount(order.amount),
    asset: canonicalAsset(order.asset),
    memo: validMemo(order.memo),
  };
}

/** Identifies what is being paid, so that an orderId cannot be reused for something else. */
export function intentHash(account: string, order: ValidOrder): string {
  // JSON keeps the fields unambiguous: no two different lists serialize equally.
  const intent = JSON.stringify([account, order.destination, order.asset, order.amount, order.memo]);
  return createHash("sha256").update(intent).digest("hex");
}

function validDestination(destination: string): string {
  const valid =
    typeof destination === "string" &&
    (StrKey.isValidEd25519PublicKey(destination) || StrKey.isValidMed25519PublicKey(destination));
  // The value is not echoed: a secret key could have been passed by mistake.
  if (!valid) throw new TypeError("destination must be a valid G... or M... address");
  return destination;
}

function canonicalAmount(amount: string): string {
  const match = typeof amount === "string" ? /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount) : null;
  if (!match) throw new TypeError("amount must be a decimal string with at most 7 decimals");
  const [, units = "0", decimals = ""] = match;
  const stroops = BigInt(units) * STROOPS_PER_UNIT + BigInt(decimals.padEnd(7, "0"));
  if (stroops <= 0n || stroops > MAX_STROOPS) throw new TypeError("amount is out of range");
  return `${stroops / STROOPS_PER_UNIT}.${(stroops % STROOPS_PER_UNIT).toString().padStart(7, "0")}`;
}

function canonicalAsset(asset: PayOrder["asset"]): string {
  if (asset === undefined) return "native";
  try {
    return new Asset(asset.code, asset.issuer).toString();
  } catch (cause) {
    throw new TypeError("asset must have a valid code and issuer", { cause });
  }
}

function validMemo(memo: string | undefined): string | null {
  if (memo === undefined) return null;
  if (typeof memo !== "string" || memo === "" || Buffer.byteLength(memo) > MAX_MEMO_BYTES) {
    throw new TypeError(`memo must be a non-empty text of at most ${MAX_MEMO_BYTES} bytes`);
  }
  return memo;
}
