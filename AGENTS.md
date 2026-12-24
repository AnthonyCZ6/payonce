# AGENTS.md

Guidance for coding agents and contributors. Read [README.md](README.md) for what payOnce does.

## Commands

```bash
npm ci
npm run typecheck
npm test                      # offline: simulated RPC and Horizon
npm run build                 # tsc, into dist/
npm run demo                  # testnet, about a minute; writes evidence/run-*.json
npm run experiment:sequence   # testnet, about 40 seconds
npx vitest run test/store.test.ts -t "part of the name"
```

Requires Node.js 24 or later. Typecheck, tests and build must pass before a commit; CI runs the same three. Run the demo after changing anything in `src/`.

## Map

| File | Role |
|---|---|
| `src/payonce.ts` | `pay`, `status`, `recover`; the loop that moves an order forward |
| `src/reconcile.ts` | Decides what happened, from RPC and Horizon. The order of its steps matters |
| `src/store.ts` | SQLite: orders and signed transactions |
| `src/transaction.ts` | Builds, signs and parses transactions; reads result codes |
| `src/validate.ts` | Input validation, canonical form and `intentHash` |
| `test/sim.ts` | In-memory network with injectable faults |
| `demo/` | Fault proxy, a client that is wrong on purpose, and the five scenes |

## Rules that must never break

A mistake here pays someone twice. Every rule has at least one test; keep it that way.

1. The signed transaction is on disk before it is sent.
2. A network error or timeout never produces `FAILED` or `NOT_INCLUDED`.
3. Until it expires, resend the same transaction. Never sign another.
4. Use a new sequence only when every earlier transaction of the order is proven not included. Check all hashes, not just the last.
5. Compare deadlines with ledger close time, never with the server's clock.
6. Read the sequence at a ledger no older than the one that proved the expiry.
7. Horizon proves an absence only if it has that ledger and its history starts before the first send.
8. When in doubt, `UNKNOWN`. Never guess.
9. One open order per account.
10. The secret key never reaches the database, logs or repository.

## Easy to get wrong

- The answer to `sendTransaction` settles nothing. An included transaction can return `txBadSeq` when sent again. Only `reconcile()` decides.
- `Store.addAttempt` and `Store.finish` return `false` if the order moved on since the caller read it. Then nothing may be sent or concluded: start again from what is stored.
- A verdict belongs to one sequence and a set of attempts. After a reopen, an old verdict must not close the new round.
- Conclusions based on not finding something must be confirmed by a later reading, because replicas lag.
- Public RPC has several nodes: two transactions with the same sequence can both answer `PENDING`.
- Sequences are 64-bit: `bigint` in code, `TEXT` in SQLite. Amounts are strings.
- In `@stellar/stellar-sdk` 17, `tx.hash()` returns a `Uint8Array`. Use `Buffer.from(tx.hash()).toString("hex")`.

## Conventions

- Keep `@stellar/stellar-sdk` at the exact version in `package.json`.
- Tests must not use the network.
- README claims must be verifiable from this repository.
- Never commit `.env` files, databases or secret keys. Evidence files hold public data only.
