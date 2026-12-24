/**
 * Runs every scene against Stellar testnet. Each scene has its own throwaway account
 * and its own fault proxy, so they run at the same time. Payments are counted by
 * reading the network, never from the library's records.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { PayOnce, type PayResult } from "../src/index.js";
import { type FaultProxy, type ProxyOptions, startFaultProxy } from "./fault-proxy.js";
import { naivePay } from "./naive-client.js";
import {
  fundedAccount,
  HORIZON_URL,
  type NetworkPayment,
  PASSPHRASE,
  paymentsFrom,
  RPC_URL,
  server,
  until,
} from "./testnet.js";

const AMOUNT = "25";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));

interface SceneContext {
  signer: Keypair;
  proxy: FaultProxy;
  dbPath: string;
  order: { orderId: string; destination: string; amount: string };
}

interface Scene {
  name: string;
  expectedPayments: number;
  /** Different transactions the client must have signed. */
  expectedSigned: number;
  proxy: Omit<ProxyOptions, "target">;
  /** Returns what the client reported, and whether it was what the scene expects. */
  run(ctx: SceneContext): Promise<{ result: unknown; asExpected: boolean }>;
}

interface SceneReport {
  scene: string;
  account: string;
  orderId: string;
  expectedPayments: number;
  result: unknown;
  signedTransactions: { hash: string; sequence: string }[];
  payments: NetworkPayment[];
  passed: boolean;
}

function openPayOnce({ signer, proxy, dbPath }: SceneContext, timeoutSeconds = 60): PayOnce {
  return new PayOnce({
    secretKey: signer.secret(),
    networkPassphrase: PASSPHRASE,
    rpcUrl: proxy.url,
    horizonUrl: HORIZON_URL,
    dbPath,
    timeoutSeconds,
  });
}

/** 1. The response is lost, so the naive client signs and sends another transaction. */
const naive: Scene = {
  name: "1. Naive client, response lost",
  expectedPayments: 2,
  expectedSigned: 2,
  proxy: { decide: ({ count }) => (count === 1 ? "drop-response" : "pass") },
  async run({ signer, proxy, order }) {
    const hash = await naivePay(proxy.url, signer, order);
    return { result: { reported: "one payment", hash }, asExpected: true };
  },
};

/** 2. Every response is lost and the server calls pay() five times. */
const lostResponse: Scene = {
  name: "2. payOnce, response lost, 5 calls",
  expectedPayments: 1,
  expectedSigned: 1,
  proxy: { decide: () => "drop-response" },
  async run(ctx) {
    const payOnce = openPayOnce(ctx);
    const results: PayResult[] = [];
    for (let call = 0; call < 5; call++) results.push(await payOnce.pay(ctx.order));
    payOnce.close();
    return { result: results, asExpected: results.every((r) => r.status === "PAID") };
  },
};

/** 3. The process is killed right after the network got the payment. Another one resumes. */
function crash(): Scene {
  let kill = async (): Promise<void> => {};
  return {
    name: "3. payOnce, process killed after sending",
    expectedPayments: 1,
    expectedSigned: 1,
    proxy: { decide: () => "drop-response", onForwarded: () => kill() },
    async run(ctx) {
      const first = startWorker("pay", ctx);
      kill = async () => {
        first.kill();
        await first.exited;
      };
      const crashed = await first.exited;
      kill = async () => {};
      const { code, output } = await startWorker("recover", ctx).exited;
      const recovered: PayResult[] = code === 0 ? JSON.parse(output) : [];
      return {
        result: { firstProcess: crashed.output || "killed before reporting", recovered },
        asExpected: crashed.output === "" && recovered.length === 1 && recovered[0]?.status === "PAID",
      };
    },
  };
}

/** 4. Nothing reaches the network until the first transaction expires. */
const neverArrived: Scene = {
  name: "4. payOnce, first transaction never arrives",
  expectedPayments: 1,
  expectedSigned: 2,
  proxy: { decide: ({ distinct }) => (distinct === 1 ? "drop-request" : "pass") },
  async run(ctx) {
    const payOnce = openPayOnce(ctx, 20);
    const result = await payOnce.pay(ctx.order);
    payOnce.close();
    return { result, asExpected: result.status === "PAID" };
  },
};

/** 5. Another system uses the sequence before the payment reaches the network. */
const sequenceTaken: Scene = {
  name: "5. payOnce, sequence used by another system",
  expectedPayments: 0,
  expectedSigned: 1,
  proxy: { decide: () => "drop-request" },
  async run(ctx) {
    const payOnce = openPayOnce(ctx);
    await payOnce.pay(ctx.order, { waitMs: 0 });
    await foreignTransaction(ctx.signer);
    const result = await payOnce.pay(ctx.order);
    payOnce.close();
    return { result, asExpected: result.status === "NOT_INCLUDED" && result.reason === "sequence_taken" };
  },
};

/** Uses the account's next sequence for something that is not a payment. */
async function foreignTransaction(signer: Keypair): Promise<void> {
  const account = await until("reading account", () => server.getAccount(signer.publicKey()));
  const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
    .setTimeout(90)
    .build();
  tx.sign(signer);
  const hash = Buffer.from(tx.hash()).toString("hex");
  await until("foreign transaction", async () => {
    const { status } = await server.getTransaction(hash);
    if (status === "SUCCESS") return true;
    await server.sendTransaction(tx);
    return undefined;
  });
}

function startWorker(action: "pay" | "recover", { signer, proxy, dbPath, order }: SceneContext) {
  const child = spawn(process.execPath, ["--import", "tsx", WORKER, action], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      PAYONCE_SECRET_KEY: signer.secret(),
      PAYONCE_NETWORK_PASSPHRASE: PASSPHRASE,
      PAYONCE_RPC_URL: proxy.url,
      PAYONCE_HORIZON_URL: HORIZON_URL,
      PAYONCE_DB_PATH: dbPath,
      DEMO_ORDER_ID: order.orderId,
      DEMO_DESTINATION: order.destination,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  const exited = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  return { exited, kill: () => child.kill("SIGKILL") };
}

async function play(scene: Scene, index: number, destination: string, dir: string): Promise<SceneReport> {
  const signer = await fundedAccount();
  const account = signer.publicKey();
  const order = { orderId: `demo-${index + 1}-${account.slice(-8)}`, destination, amount: AMOUNT };
  const proxy = await startFaultProxy({ target: RPC_URL, ...scene.proxy });
  try {
    const { result, asExpected } = await scene
      .run({ signer, proxy, order, dbPath: join(dir, `${index}.db`) })
      .catch((error: unknown) => ({ result: { error: String(error) }, asExpected: false }));
    const payments = await paymentsFrom(account);
    const signedTransactions = [...proxy.transactions].map(describe);
    const memo = createHash("sha256").update(order.orderId).digest("hex");
    const passed =
      asExpected &&
      payments.length === scene.expectedPayments &&
      payments.every((p) => p.memo === memo && Number(p.amount) === Number(AMOUNT)) &&
      signedTransactions.length === scene.expectedSigned;
    console.log(`${passed ? "ok  " : "FAIL"} ${scene.name}`);
    return {
      scene: scene.name,
      account,
      orderId: order.orderId,
      expectedPayments: scene.expectedPayments,
      result,
      signedTransactions,
      payments,
      passed,
    };
  } finally {
    proxy.close();
  }
}

function describe(transaction: string): { hash: string; sequence: string } {
  const tx = TransactionBuilder.fromXDR(transaction, PASSPHRASE);
  return { hash: Buffer.from(tx.hash()).toString("hex"), sequence: "sequence" in tx ? tx.sequence : "" };
}

function printSummary(reports: SceneReport[]): void {
  console.log("\nPayments counted on the network, for one order per scene:");
  console.table(
    reports.map((r) => ({
      scene: r.scene,
      signed: r.signedTransactions.length,
      payments: r.payments.length,
      expected: r.expectedPayments,
      ok: r.passed,
    })),
  );
  for (const report of reports) {
    console.log(`${report.scene}\n  account ${EXPLORER}/account/${report.account}`);
    for (const { hash } of report.payments) console.log(`  payment ${EXPLORER}/tx/${hash}`);
  }
}

const startedAt = new Date().toISOString();
console.log("Running 5 scenes on Stellar testnet. This takes about a minute.\n");
const dir = await mkdtemp(join(tmpdir(), "payonce-demo-"));
const destination = (await fundedAccount()).publicKey();
const scenes = [naive, lostResponse, crash(), neverArrived, sequenceTaken];
const reports = await Promise.all(scenes.map((scene, index) => play(scene, index, destination, dir)));
printSummary(reports);

await mkdir("evidence", { recursive: true });
const file = `evidence/run-${startedAt.replace(/[:.]/g, "-")}.json`;
await writeFile(file, `${JSON.stringify({ startedAt, network: PASSPHRASE, destination, scenes: reports }, null, 2)}\n`);
console.log(`\nEvidence: ${file}`);
await rm(dir, { recursive: true, force: true }).catch(() => console.warn(`Could not delete ${dir}`));

if (!reports.every((r) => r.passed)) {
  console.error("At least one scene did not behave as expected.");
  process.exitCode = 1;
}
