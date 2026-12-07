import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";

/** Hard ceiling on the request body after decompression protects the center from gzip bombs. */
export const MAX_INGEST_BYTES = 16 * 1024 * 1024;

export type IngestBody =
  | { readonly ok: true; readonly value: unknown; readonly bytes: number }
  | {
      readonly ok: false;
      readonly status: 400 | 413 | 415;
      readonly code: string;
    };

/** Reads a raw ingest body, streaming gzip decompression with a strict output cap. */
export async function readIngestJson(request: Request): Promise<IngestBody> {
  const encoding = request.headers
    .get("content-encoding")
    ?.trim()
    .toLowerCase();
  if (
    encoding !== undefined &&
    encoding !== "" &&
    encoding !== "identity" &&
    encoding !== "gzip"
  ) {
    return { ok: false, status: 415, code: "unsupported_encoding" };
  }
  const body = request.body;
  if (body === null) return { ok: true, value: undefined, bytes: 0 };
  const source = Readable.fromWeb(body as WebReadableStream<Uint8Array>);
  const decoder = encoding === "gzip" ? createGunzip() : undefined;
  // compose forwards source and decoder errors and tears both sides down; pipe would leave
  // source errors unhandled and crash the center when a client aborts mid-body.
  const stream = decoder === undefined ? source : source.compose(decoder);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk as Uint8Array);
      total += bytes.length;
      if (total > MAX_INGEST_BYTES) {
        return { ok: false, status: 413, code: "payload_too_large" };
      }
      chunks.push(bytes);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: encoding === "gzip" ? "invalid_gzip" : "invalid_body",
    };
  } finally {
    // Every exit path must release the web request body, especially after an overflow return.
    stream.destroy();
    decoder?.destroy();
    source.destroy();
  }
  try {
    return {
      ok: true,
      value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      bytes: total,
    };
  } catch {
    return { ok: false, status: 400, code: "invalid_envelope" };
  }
}
