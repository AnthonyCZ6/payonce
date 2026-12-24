/**
 * Server process for the crash scene. "pay" starts a payment and is killed by the
 * demo in the middle of it. "recover" is the restarted server.
 */
import { PayOnce } from "../src/index.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const payOnce = new PayOnce({
  secretKey: env("PAYONCE_SECRET_KEY"),
  networkPassphrase: env("PAYONCE_NETWORK_PASSPHRASE"),
  rpcUrl: env("PAYONCE_RPC_URL"),
  horizonUrl: env("PAYONCE_HORIZON_URL"),
  dbPath: env("PAYONCE_DB_PATH"),
});

const results =
  process.argv[2] === "recover"
    ? await payOnce.recover()
    : [await payOnce.pay({ orderId: env("DEMO_ORDER_ID"), destination: env("DEMO_DESTINATION"), amount: "25" })];

console.log(JSON.stringify(results));
payOnce.close();
