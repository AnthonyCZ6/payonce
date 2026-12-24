import { expect, test } from "vitest";
import { AccountBusyError, OrderConflictError } from "../src/index.js";

test("OrderConflictError identifies the conflicting order", () => {
  const error = new OrderConflictError("invoice-1042");

  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("OrderConflictError");
  expect(error.orderId).toBe("invoice-1042");
  expect(error.message).toContain("invoice-1042");
});

test("AccountBusyError identifies the busy account", () => {
  const error = new AccountBusyError("GACCOUNT");

  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("AccountBusyError");
  expect(error.account).toBe("GACCOUNT");
  expect(error.message).toContain("GACCOUNT");
});
