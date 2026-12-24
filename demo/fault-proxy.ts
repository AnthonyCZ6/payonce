/** HTTP proxy placed between a client and Stellar RPC. It only tampers with sendTransaction. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Mode =
  /** Forward the request and its response. */
  | "pass"
  /** Forward the request to the network, then cut the connection without answering. */
  | "drop-response"
  /** Cut the connection without forwarding anything. */
  | "drop-request"
  /** Answer TRY_AGAIN_LATER without forwarding anything. */
  | "try-again";

export interface SendAttempt {
  /** Signed transaction, in XDR. */
  transaction: string;
  /** How many sends the proxy has seen, including this one. */
  count: number;
  /** How many different transactions it has seen, including this one. */
  distinct: number;
}

export interface ProxyOptions {
  target: string;
  /** Chooses what happens to each send. */
  decide: (attempt: SendAttempt) => Mode;
  /** Runs once the network has answered a send, before the client can know. */
  onForwarded?: () => Promise<void> | void;
}

export interface FaultProxy {
  url: string;
  /** Every different transaction seen, in XDR. */
  transactions: ReadonlySet<string>;
  close(): void;
}

export async function startFaultProxy({ target, decide, onForwarded }: ProxyOptions): Promise<FaultProxy> {
  const transactions = new Set<string>();
  let count = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const call = JSON.parse(body);
    if (call.method !== "sendTransaction") return forward(body, res);

    const { transaction } = call.params;
    transactions.add(transaction);
    count += 1;
    const mode = decide({ transaction, count, distinct: transactions.size });
    if (mode === "drop-request") {
      req.socket.destroy();
      return;
    }
    if (mode === "try-again") {
      const result = { status: "TRY_AGAIN_LATER", hash: "0".repeat(64), latestLedger: 0, latestLedgerCloseTime: "0" };
      respond(res, 200, JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      return;
    }
    const answer = await post(body);
    await onForwarded?.();
    if (mode === "drop-response") req.socket.destroy();
    else respond(res, answer.status, answer.text);
  }

  async function post(body: string): Promise<{ status: number; text: string }> {
    const answer = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    return { status: answer.status, text: await answer.text() };
  }

  async function forward(body: string, res: ServerResponse): Promise<void> {
    const answer = await post(body);
    respond(res, answer.status, answer.text);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch(() => req.socket.destroy()); // The client sees a network error.
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });

  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    transactions,
    close() {
      http.close();
      http.closeAllConnections();
    },
  };
}

function respond(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "application/json" }).end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
