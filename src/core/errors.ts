export type FloosErrorCode =
  | "not_found"
  | "invalid_state"
  | "conflict"
  | "invalid_input"
  | "gateway_error";

export class FloosError extends Error {
  readonly code: FloosErrorCode;
  readonly details?: unknown;

  constructor(code: FloosErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "FloosError";
    this.code = code;
    this.details = details;
  }
}
