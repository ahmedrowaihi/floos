import { num, text } from "./json.ts";
import type { Json } from "./types.ts";

/** Browser details 3-D Secure needs. `floos/checkout` collects them; gateways read them from the card step. */
export type BrowserInfo = {
  colorDepth?: number;
  screenHeight?: number;
  screenWidth?: number;
  language?: string;
  timeZone?: number;
};

export function collectBrowser(): BrowserInfo {
  if (typeof screen === "undefined") {
    return {};
  }
  return {
    colorDepth: screen.colorDepth,
    screenHeight: screen.height,
    screenWidth: screen.width,
    language: navigator.language,
    timeZone: new Date().getTimezoneOffset(),
  };
}

export function readBrowser(value: Json | undefined): BrowserInfo {
  return {
    colorDepth: num(value, "colorDepth"),
    screenHeight: num(value, "screenHeight"),
    screenWidth: num(value, "screenWidth"),
    language: text(value, "language"),
    timeZone: num(value, "timeZone"),
  };
}
