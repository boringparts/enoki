import { createHash, timingSafeEqual } from "node:crypto";

export const tokenPattern = /^[A-Za-z0-9._~+/-]+=*$/u;

export function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function bearerToken(
  authorization: string | undefined,
): string | undefined {
  const match = authorization?.match(/^Bearer +([^ ]+)$/iu);
  const token = match?.[1];
  return token !== undefined && tokenPattern.test(token) ? token : undefined;
}

export function matchesToken(token: string, expectedHash: Buffer): boolean {
  return timingSafeEqual(tokenHash(token), expectedHash);
}
