import { describe, expect, it } from "vite-plus/test";
import { fromDecimal, minorUnits, toDecimal } from "./money.ts";

describe("money", () => {
  it("uses each currency's decimals", () => {
    expect(minorUnits("SAR")).toBe(2);
    expect(minorUnits("kwd")).toBe(3);
    expect(minorUnits("JPY")).toBe(0);
    expect(minorUnits("VND")).toBe(0);
    expect(minorUnits("CLP")).toBe(0);
  });

  it("formats minor units", () => {
    expect(toDecimal(1050, "SAR")).toBe("10.50");
    expect(toDecimal(5, "SAR")).toBe("0.05");
    expect(toDecimal(1500, "KWD")).toBe("1.500");
    expect(toDecimal(100, "JPY")).toBe("100");
  });

  it("parses decimals", () => {
    expect(fromDecimal("10.5", "SAR")).toBe(1050);
    expect(fromDecimal("1.250", "BHD")).toBe(1250);
    expect(fromDecimal("7", "SAR")).toBe(700);
    expect(() => fromDecimal("1.234", "SAR")).toThrow(RangeError);
    expect(() => fromDecimal("-1", "SAR")).toThrow(RangeError);
  });

  it("rejects fractional or negative minor units", () => {
    expect(() => toDecimal(10.5, "SAR")).toThrow(RangeError);
    expect(() => toDecimal(-1, "SAR")).toThrow(RangeError);
  });
});
