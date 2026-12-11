import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { crc32 } from "node:zlib";

import { DOMParser, onWarningStopParsing } from "@xmldom/xmldom";

export type WebAppearance = {
  readonly title?: string | undefined;
  readonly faviconPath?: string | undefined;
};

export type WebDocument = {
  readonly root: string;
  readonly index?: string;
};

const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function isPng(bytes: Buffer): boolean {
  if (
    bytes.length < 45 ||
    !bytes.subarray(0, 16).equals(pngHeader) ||
    bytes.readUInt32BE(16) === 0 ||
    bytes.readUInt32BE(20) === 0
  ) {
    return false;
  }
  let hasPixels = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (
      end + 4 > bytes.length ||
      crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)
    ) {
      return false;
    }
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    if (kind === "IDAT" && size > 0) hasPixels = true;
    if (kind === "IEND")
      return size === 0 && hasPixels && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
}

function isIconBitmap(bytes: Buffer, width: number, height: number): boolean {
  if (bytes.length < 12) return false;
  const header = bytes.readUInt32LE(0);
  if (header > bytes.length || ![12, 40, 52, 56, 108, 124].includes(header))
    return false;
  const core = header === 12;
  const bitmapWidth = core ? bytes.readUInt16LE(4) : bytes.readInt32LE(4);
  const bitmapHeight = core ? bytes.readUInt16LE(6) : bytes.readInt32LE(8);
  const bits = bytes.readUInt16LE(core ? 10 : 14);
  if (
    bitmapWidth !== width ||
    ![height, height * 2].includes(Math.abs(bitmapHeight)) ||
    bytes.readUInt16LE(core ? 8 : 12) !== 1 ||
    ![1, 4, 8, 16, 24, 32].includes(bits)
  ) {
    return false;
  }
  const colors =
    (core ? 0 : bytes.readUInt32LE(32)) || (bits <= 8 ? 2 ** bits : 0);
  const rowBytes = Math.ceil((width * bits) / 32) * 4;
  return header + colors * (core ? 3 : 4) + height * rowBytes <= bytes.length;
}

function iconType(file: string, bytes: Buffer): string | undefined {
  switch (extname(file).toLowerCase()) {
    case ".svg": {
      const root = new DOMParser({
        onError: onWarningStopParsing,
      }).parseFromString(
        bytes.toString("utf8"),
        "image/svg+xml",
      ).documentElement;
      if (
        root?.localName === "svg" &&
        root.namespaceURI === "http://www.w3.org/2000/svg"
      ) {
        return "image/svg+xml";
      }
      break;
    }
    case ".png":
      if (isPng(bytes)) return "image/png";
      break;
    case ".ico": {
      if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x00010000) break;
      const count = bytes.readUInt16LE(4);
      const directoryEnd = 6 + count * 16;
      if (count === 0 || directoryEnd > bytes.length) break;
      for (let entry = 6; entry < directoryEnd; entry += 16) {
        const size = bytes.readUInt32LE(entry + 8);
        const offset = bytes.readUInt32LE(entry + 12);
        if (
          size === 0 ||
          offset < directoryEnd ||
          offset + size > bytes.length
        ) {
          return undefined;
        }
        const image = bytes.subarray(offset, offset + size);
        if (
          !isPng(image) &&
          !isIconBitmap(image, bytes[entry] || 256, bytes[entry + 1] || 256)
        ) {
          return undefined;
        }
      }
      return "image/x-icon";
    }
  }
  return undefined;
}

/** Keep the built defaults available if an optional override cannot be loaded. */
export async function prepareWebDocument(
  root: string,
  appearance: WebAppearance | undefined,
  warn: (code: string) => void,
): Promise<WebDocument> {
  const title = appearance?.title?.trim();
  const file = appearance?.faviconPath;
  let favicon: string | undefined;
  if (file !== undefined) {
    try {
      if (!(await stat(file)).isFile())
        throw new Error("Expected a favicon file");
      const bytes = await readFile(file);
      const type = iconType(file, bytes);
      if (type === undefined) throw new Error("Unsupported favicon format");
      favicon = `data:${type};base64,${bytes.toString("base64")}`;
    } catch {
      warn("invalid_web_favicon");
    }
  }
  if (!title && favicon === undefined) return { root };

  try {
    let index = await readFile(join(root, "index.html"), "utf8");
    if (title) {
      const escaped = title
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      index = index.replace(
        /<title>[^<]*<\/title>/u,
        () => `<title>${escaped}</title>`,
      );
    }
    if (favicon !== undefined) {
      index = index.replace(
        /<link\s+id="enoki-favicon"[^>]*>/u,
        () => `<link id="enoki-favicon" rel="icon" href="${favicon}">`,
      );
    }
    return { root, index };
  } catch {
    warn("web_document_unavailable");
    return { root };
  }
}
