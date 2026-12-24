# payOnce

[![CI](https://github.com/AnthonyCZ6/payonce/actions/workflows/ci.yml/badge.svg)](https://github.com/AnthonyCZ6/payonce/actions/workflows/ci.yml)

At-most-once payments on Stellar, for TypeScript backends.

```ts
const result = await payOnce.pay({ orderId: "invoice-1042", destination: "G...", amount: "25" });
```

Call it once or twenty times, through network failures and server crashes: **the order is paid at most once**, and the library tells you what happened, or admits that it cannot know.

> **Status: hackathon MVP, testnet only.** Not audited, not published on npm, and never run with real money.

## The problem

Sending a payment takes two steps: submit the transaction, then ask whether it was included. If the connection drops in between, the server does not know if the money left. If it signs a new transaction to be safe, the customer may be paid twice.

`npm run demo` reproduces it on testnet: a naive client loses one response, and one order becomes **two payments**.

## Who it is for

Backend developers who send automatic payments from an account they own: payroll, marketplace payouts, refunds, remittances, bots.

It is not a wallet, a contract or a hosted service. It does not cover payments signed by a person in a wallet, Soroban contracts, or accounts shared by several systems.

## How to run

You need Node.js 24 or later. The demo needs internet access, but no configuration: it creates throwaway testnet accounts.

```bash
git clone https://github.com/AnthonyCZ6/payonce.git
cd payonce
npm ci
npm run demo   # Stellar testnet, about a minute
npm test       # offline
```

| Scene | What happens | Payments on the network |
|---|---|---|
| 1. Naive client (wrong on purpose) | The response is lost, so it signs another transaction | **2** |
| 2. payOnce | Every response is lost, and `pay()` is called 5 times | **1** |
| 3. payOnce | The process is killed right after sending; another one resumes | **1** |
| 4. payOnce | The first transaction never reaches the network and expires | **1** |
| 5. payOnce | Another system uses the account's sequence number | **0**, reported as `NOT_INCLUDED` |

Payments are counted by reading the network, not the library's own records. The failures come from a [local proxy](demo/fault-proxy.ts) that cuts connections between the client and Stellar RPC.

Transaction hashes from a complete run: [`evidence/run-2026-12-24T17-31-46-398Z.json`](evidence/run-2026-12-24T17-31-46-398Z.json). Testnet is reset periodically, so they will eventually disappear from explorers; run the demo to get new ones.

## Usage

```ts
import { PayOnce } from "payonce";

const payOnce = new PayOnce({
  secretKey: process.env.PAYONCE_SECRET_KEY!, // a DEDICATED account
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  dbPath: "./payonce.db", // persistent file
});

await payOnce.recover(); // when the server starts

const result = await payOnce.pay({
  orderId: "invoice-1042",
  destination: "G...", // or M...
  amount: "25", // text, never a number
  asset: { code: "USDC", issuer: "G..." }, // optional; XLM by default
  memo: "ref 7", // optional; sha256(orderId) by default
});
```

| Result | Meaning | What to do |
|---|---|---|
| `PAID` | The payment is in a ledger | Nothing |
| `FAILED` | Included, but the network rejected it (for example, no trustline). No money moved | Fix it and use a **new** `orderId` |
| `PENDING` | Not settled yet | Call again with the same `orderId` |
| `NOT_INCLUDED` | Proven: it did not and will not enter | You may call again with the same `orderId` |
| `UNKNOWN` | Nobody can prove what happened | **Do not pay again.** A person must review it |

- `pay(order, { waitMs })` waits up to 60 seconds by default, then returns `PENDING`.
- `status(orderId)` looks an order up and never sends anything.
- `recover()` resumes unfinished orders.
- `close()` stops waiting and closes the database.

It throws `OrderConflictError` if an `orderId` is reused with other payment details, `AccountBusyError` if another order stays unresolved, and `AccountNotFoundError` if the paying account does not exist. Invalid input throws `TypeError`.

Some exchanges require their own memo to credit a deposit. Pass it in `memo`.

## Conditions for the guarantee

1. **A dedicated account.** Nothing else may send transactions from it. If something does, payOnce still does not pay twice, but orders may end as `NOT_INCLUDED`.
2. **One database.** Several processes may share one SQLite file on the same machine. If you delete the file, or use two for the same account, **the same order can be paid twice**.

## How it works

Every Stellar transaction uses up a sequence number of its account, even if the payment fails. That gives three rules:

1. Two transactions with the same account and sequence number are never both included.
2. If the sequence is still free and the transaction's deadline has passed, it was not included and never will be. Signing another one **with the same sequence** is safe.
3. If the sequence was used, look for our transaction hashes. If one of them used it, the order is settled. If not, another transaction did.

So payOnce saves the signed transaction to disk **before** sending it, resends exactly the same one until it expires, and never treats a network error as an answer. Deadlines are compared with ledger time, not the server's clock. When a conclusion depends on *not* finding something, it is checked again 10 seconds later, because public servers have replicas that lag. The logic is in [`src/reconcile.ts`](src/reconcile.ts) and [`src/payonce.ts`](src/payonce.ts).

`npm run experiment:sequence` tests rules 1 and 2 on testnet. In [one run](evidence/same-sequence-2026-12-24T17-34-20-693Z.json), the network queued two payments with the same sequence, and only one was included.

## Limits

- Classic payments only: no Soroban contracts, and no `C...` destinations.
- One order at a time per account. A payment takes a few seconds, so this is not for high volume.
- No fee bumps, multisig, KMS or parallel accounts. The fee bid is fixed at 0.001 XLM, so payments may expire during fee surges.
- `UNKNOWN` can happen if an order is checked so late that the servers no longer keep its history.
- `node:sqlite` prints an "experimental" warning in Node.js 24.
- `@stellar/stellar-sdk` 17.5.0 pins a version of `axios` with known vulnerabilities. This repository overrides it; projects that install payOnce would need the same override.

Not done yet: mainnet testing, an independent audit, and trials by people outside the project.

## Development

```bash
npm run typecheck
npm test
npm run build
npx vitest run test/payonce.test.ts -t "20 simultaneous"   # one test
```

Contributors and coding agents: read [AGENTS.md](AGENTS.md) first.

## License

[MIT](LICENSE)
