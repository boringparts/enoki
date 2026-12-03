import { decodeUtf8Base64Url, encodeUtf8Base64Url } from "./base64url.ts";

/** Encodes a tagged JSON tuple as a single URL-safe opaque token. */
export function encodeTaggedRef(
  prefix: string,
  tuple: readonly unknown[],
): string {
  return `${prefix}${encodeUtf8Base64Url(JSON.stringify(tuple))}`;
}

/** Decodes a tagged JSON tuple token, returning undefined if syntax or prefix mismatches. */
export function decodeTaggedRef(
  prefix: string,
  ref: string,
): readonly unknown[] | undefined {
  if (!ref.startsWith(prefix)) return undefined;
  const json = decodeUtf8Base64Url(ref.slice(prefix.length));
  if (json === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
