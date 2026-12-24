import { createHash } from "node:crypto";
import {
  Account,
  Asset,
  type Keypair,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import type { ValidOrder } from "./validate.js";

/** Maximum fee bid. The network charges only what the ledger requires. */
const MAX_FEE_STROOPS = "10000";

export interface SignedPayment {
  hash: string;
  xdr: string;
  sequence: bigint;
  /** Unix seconds, compared by the network with the ledger close time. */
  maxTime: number;
}

export interface PaymentInput {
  signer: Keypair;
  networkPassphrase: string;
  sequence: bigint;
  maxTime: number;
  order: ValidOrder;
}

export function signPayment({ signer, networkPassphrase, sequence, maxTime, order }: PaymentInput): SignedPayment {
  // The builder uses the account's sequence plus one.
  const source = new Account(signer.publicKey(), (sequence - 1n).toString());
  const tx = new TransactionBuilder(source, {
    fee: MAX_FEE_STROOPS,
    networkPassphrase,
    timebounds: { minTime: 0, maxTime },
  })
    .addOperation(
      Operation.payment({ destination: order.destination, asset: toAsset(order.asset), amount: order.amount }),
    )
    .addMemo(order.memo === null ? Memo.hash(sha256Hex(order.orderId)) : Memo.text(order.memo))
    .build();
  tx.sign(signer);
  return { hash: Buffer.from(tx.hash()).toString("hex"), xdr: tx.toXDR(), sequence, maxTime };
}

/** Restores a stored transaction so that exactly the same bytes can be sent again. */
export function parseSigned(envelope: string, networkPassphrase: string): Transaction {
  const tx = TransactionBuilder.fromXDR(envelope, networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error("Stored transaction is not a plain payment");
  return tx;
}

/** The most specific reason in a result: the payment's own code, or the transaction's. */
export function resultCode({ result }: xdr.TransactionResult): string {
  if (result.type !== "txFailed") return result.type;
  const [operation] = result.results;
  if (!operation) return result.type;
  if (operation.type !== "opInner") return operation.type;
  return operation.tr.type === "payment" ? operation.tr.paymentResult.type : operation.tr.type;
}

function toAsset(asset: string): Asset {
  if (asset === "native") return Asset.native();
  const [code = "", issuer] = asset.split(":");
  return new Asset(code, issuer);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
