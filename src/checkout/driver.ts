import type { JsonObject } from "../core/types.ts";

export const fieldNames = ["number", "securityCode", "expiryMonth", "expiryYear", "nameOnCard"] as const;

export type FieldName = (typeof fieldNames)[number];

/** What a gateway's hosted field reports as the shopper types. The card data never leaves its iframe. */
export interface FieldState {
  empty: boolean;
  valid: boolean;
  focused: boolean;
  /** Why the value is invalid, e.g. `invalid_value` or `expired`. */
  error?: string;
}

/** Emitted by a driver; `floos/checkout` folds these into its state. */
export type FieldEvent =
  | { type: "field"; field: FieldName; change: Partial<FieldState> }
  | { type: "brand"; brand?: string };

/** CSS properties in kebab case, e.g. `{ "font-size": "16px", color: "#111" }`. */
export type FieldStyle = Partial<Record<string, string>>;

/** Styles for the text inside the hosted fields, by state. Style their containers with your own CSS. */
export interface FieldAppearance {
  base?: FieldStyle;
  focus?: FieldStyle;
  hover?: FieldStyle;
  placeholder?: FieldStyle;
  valid?: FieldStyle;
  invalid?: FieldStyle;
}

/** Mounts a gateway's secure card fields into host-owned elements and turns them into a server input. */
export interface CardDriver {
  gateway: string;
  mount(data: Record<string, string>, emit: (event: FieldEvent) => void): Promise<void>;
  collect(): Promise<JsonObject>;
  destroy?(): void;
}
