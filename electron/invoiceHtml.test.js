import assert from "node:assert/strict";
import test from "node:test";
import { formatInvoiceTableTotal } from "./invoiceHtml.js";

test("invoice table totals omit zero paise and preserve non-zero paise", () => {
  assert.equal(formatInvoiceTableTotal(123), "123");
  assert.equal(formatInvoiceTableTotal(123.5), "123.50");
  assert.equal(formatInvoiceTableTotal(123.456), "123.46");
  assert.equal(formatInvoiceTableTotal(123456.5), "1,23,456.50");
});
