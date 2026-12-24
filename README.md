# payOnce

At-most-once classic payments on Stellar, for TypeScript backends that pay from a dedicated account.

> **Status: early development.** The library API is not implemented yet. What exists today is an experiment that checks, on testnet, the network rule the design relies on.

## The idea

If the connection drops while a payment is being submitted, the server cannot tell whether it went through. Signing a new transaction may pay twice.

Every Stellar transaction consumes a sequence number of its source account, and two transactions with the same account and sequence number can never both be included in the ledger. payOnce will use that rule to retry without paying twice.

## Testnet evidence

Two scenarios, each run twice on 24 December 2026 with separate accounts. In all four runs exactly one payment reached the ledger:

- **Two valid transactions, same sequence:** the first was included; the second was rejected with `txBadSeq`.
- **Expired, then replaced:** the first transaction was held back until it expired. A replacement with the same sequence was included, and the expired one was rejected with `txTooLate`.

Hashes: [`evidence/same-sequence-2026-12-24T17-08-14-576Z.json`](evidence/same-sequence-2026-12-24T17-08-14-576Z.json). Testnet is reset periodically, so these transactions will eventually disappear from explorers.

## How to run

Requires Node.js 24 or later. No environment variables are needed yet.

```bash
npm ci
npm test                      # offline
npm run build
npm run experiment:sequence   # uses Stellar testnet, takes about a minute
```

The experiment creates throwaway testnet accounts, keeps their keys in memory only, counts payments by reading the network, and writes the transaction hashes to `evidence/`.

## License

MIT
