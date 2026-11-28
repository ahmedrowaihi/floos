import type { Json, JsonObject } from "./types.ts";

/** Checks that an untrusted value (a parsed body, a `postMessage`) is JSON, so it can be read without casts. */
export function toJson(value: unknown): Json | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) {
      return value;
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJson(item) ?? null);
  }
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)]));
  }
  return undefined;
}

export function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Follows `path` through objects and arrays; `undefined` when any part is missing. */
export function field(value: Json | undefined, ...path: Array<string | number>): Json | undefined {
  return at(value, path);
}

function at(value: Json | undefined, path: Array<string | number>): Json | undefined {
  let current = value;
  for (const key of path) {
    if (Array.isArray(current) && typeof key === "number") {
      current = current[key];
    } else if (isObject(current)) {
      current = current[String(key)];
    } else {
      return undefined;
    }
  }
  return current;
}

export function text(value: Json | undefined, ...path: Array<string | number>): string | undefined {
  const found = at(value, path);
  if (typeof found === "string") {
    return found;
  }
  return undefined;
}

export function num(value: Json | undefined, ...path: Array<string | number>): number | undefined {
  const found = at(value, path);
  if (typeof found === "number") {
    return found;
  }
  return undefined;
}

export function object(value: Json | undefined, ...path: Array<string | number>): JsonObject {
  const found = at(value, path);
  if (isObject(found)) {
    return found;
  }
  return {};
}

export function list(value: Json | undefined, ...path: Array<string | number>): Array<Json> {
  const found = at(value, path);
  if (Array.isArray(found)) {
    return found;
  }
  return [];
}

export function oneOf<T extends string>(value: Json | undefined, options: ReadonlyArray<T>): T | undefined {
  return options.find((option) => option === value);
}
