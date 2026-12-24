/**
 * WRONG ON PURPOSE. Do not copy this code.
 *
 * It was written for this demo to show the bug that payOnce prevents: it treats a
 * lost response as a failed payment and signs a new transaction. It is not taken
 * from any real project.
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Asset, type Keypair, Memo, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { PASSPHRASE } from "./testnet.js";

const RETRY_DELAY_MS = 10_000;
const MAX_TRIES = 3;

export async function naivePay(
  rpcUrl: string,
  signer: Keypair,
  order: { orderId: string; destination: string; amount: string },
): Promise<string> {
  const server = new rpc.Server(rpcUrl, { allowHttp: true });
  for (let attempt = 1; ; attempt++) {
    // The mistake: every retry reads the current sequence and signs a NEW transaction.
    const account = await server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: PASSPHRASE })
      .addOperation(
        Operation.payment({ destination: order.destination, asset: Asset.native(), amount: order.amount }),
      )
      .addMemo(Memo.hash(createHash("sha256").update(order.orderId).digest("hex")))
      .setTimeout(60)
      .build();
    tx.sign(signer);
    try {
      return (await server.sendTransaction(tx)).hash;
    } catch (error) {
      if (attempt === MAX_TRIES) throw error;
      await sleep(RETRY_DELAY_MS);
    }
  }
}
