const base64UrlAlphabet =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Encodes a UTF-8 string as unpadded Base64url without relying on Node globals. */
export function encodeUtf8Base64Url(text: string): string {
  const escaped = encodeURIComponent(text);
  const bytes: number[] = [];
  for (let i = 0; i < escaped.length; i++) {
    if (escaped[i] === "%") {
      bytes.push(Number.parseInt(escaped.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(escaped.charCodeAt(i));
    }
  }
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const combined = (a << 16) | (b << 8) | c;
    output +=
      base64UrlAlphabet[(combined >> 18) & 63]! +
      base64UrlAlphabet[(combined >> 12) & 63]!;
    if (i + 1 < bytes.length)
      output += base64UrlAlphabet[(combined >> 6) & 63]!;
    if (i + 2 < bytes.length) output += base64UrlAlphabet[combined & 63]!;
  }
  return output;
}

/** Decodes an unpadded Base64url UTF-8 string, returning undefined on invalid input. */
export function decodeUtf8Base64Url(encoded: string): string | undefined {
  if (encoded.length === 0 || encoded.length % 4 === 1) return undefined;
  const values: number[] = [];
  for (const ch of encoded) {
    const index = base64UrlAlphabet.indexOf(ch);
    if (index === -1) return undefined;
    values.push(index);
  }
  const bytes: number[] = [];
  for (let i = 0; i < values.length; i += 4) {
    const c0 = values[i]!;
    const c1 = values[i + 1]!;
    const c2 = values[i + 2] ?? 0;
    const c3 = values[i + 3] ?? 0;
    const combined = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes.push((combined >> 16) & 255);
    if (i + 2 < values.length) bytes.push((combined >> 8) & 255);
    if (i + 3 < values.length) bytes.push(combined & 255);
  }
  try {
    let escaped = "";
    for (const byte of bytes)
      escaped += `%${byte.toString(16).padStart(2, "0")}`;
    return decodeURIComponent(escaped);
  } catch {
    return undefined;
  }
}
