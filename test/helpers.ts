import { Keypair, xdr } from "@stellar/stellar-sdk";
import { validateOrder, type ValidOrder } from "../src/validate.js";

export const ISSUER = Keypair.random().publicKey();
export const DESTINATION = Keypair.random().publicKey();

export function order(overrides: Partial<Parameters<typeof validateOrder>[0]> = {}): ValidOrder {
  return validateOrder({ orderId: "invoice-1042", destination: DESTINATION, amount: "25", ...overrides });
}

function result(hexBody: string): xdr.TransactionResult {
  const hex = `0000000000000064${hexBody}00000000`; // fee charged + body + ext
  return xdr.TransactionResult.fromXDR(Buffer.from(hex, "hex").toString("base64"), "base64");
}

/** txFailed with one payment operation that returned PAYMENT_NO_TRUST (-6). */
export const NO_TRUST = result("ffffffff000000010000000000000001fffffffa");
/** txFailed with one operation that returned opBadAuth (-1). */
export const OP_BAD_AUTH = result("ffffffff00000001ffffffff");
/** txInsufficientBalance (-7): the transaction failed before its operations ran. */
export const INSUFFICIENT_BALANCE = result("fffffff9");
