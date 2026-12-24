/** The orderId already exists with a different destination, amount, asset or memo. */
export class OrderConflictError extends Error {
  override readonly name = "OrderConflictError";

  constructor(readonly orderId: string) {
    super(`Order "${orderId}" already exists with different payment details`);
  }
}

/** Another unresolved order holds the account and the wait expired. */
export class AccountBusyError extends Error {
  override readonly name = "AccountBusyError";

  constructor(readonly account: string) {
    super(`Account ${account} has another unresolved order`);
  }
}

/** The paying account does not exist on the network. Nothing was signed or sent for the order. */
export class AccountNotFoundError extends Error {
  override readonly name = "AccountNotFoundError";

  constructor(readonly account: string) {
    super(`Account ${account} does not exist on the network. Fund it and call again with the same orderId`);
  }
}
