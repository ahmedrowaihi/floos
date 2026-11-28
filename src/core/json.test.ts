import { expect, it } from "vite-plus/test";
import { field, num, object, oneOf, text, toJson } from "./json.ts";

it("keeps JSON and drops what JSON can't hold", () => {
  expect(toJson({ a: [1, "x", null], b: Number.NaN, c: () => 1 })).toEqual({ a: [1, "x", null] });
  expect(toJson(undefined)).toBeUndefined();
});

it("reads typed values along a path", () => {
  const body = toJson({ order: { id: "pay_1", amount: 100 }, ctx: [{ data: { url: "https://x" } }] });
  expect(text(body, "order", "id")).toBe("pay_1");
  expect(num(body, "order", "amount")).toBe(100);
  expect(text(body, "order", "amount")).toBeUndefined();
  expect(field(body, "ctx", 0, "data", "url")).toBe("https://x");
  expect(field(body, "missing", "deeper")).toBeUndefined();
  expect(object(body, "order", "id")).toEqual({});
  expect(oneOf(text(body, "order", "id"), ["pay_1", "pay_2"])).toBe("pay_1");
  expect(oneOf("other", ["pay_1"])).toBeUndefined();
});
