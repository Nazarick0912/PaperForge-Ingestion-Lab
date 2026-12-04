import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DOMParser, type Document as XmlDocument, type Element as XmlElement } from "@xmldom/xmldom";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";

export interface OoxmlSecurityLimits {
  maxFileSizeBytes: number;
  maxZipEntries: number;
  maxTotalDecompressedBytes: number;
  maxEntryDecompressedBytes: number;
  maxXmlBytes: number;
  maxImageBytes: number;
  maxImagePixels: number;
}

export const DEFAULT_OOXML_SECURITY_LIMITS: OoxmlSecurityLimits = {
  maxFileSizeBytes: 50 * 1024 * 1024, // 50 MB compressed archive
  maxZipEntries: 2_000,
  maxTotalDecompressedBytes: 100 * 1024 * 1024, // 100 MB actual inflated bytes
  maxEntryDecompressedBytes: 25 * 1024 * 1024, // 25 MB per entry actual inflated bytes
  maxXmlBytes: 15 * 1024 * 1024, // 15 MB per XML part
  maxImageBytes: 10 * 1024 * 1024, // 10 MB per embedded image
  maxImagePixels: 16_000_000, // 16 MP max raster pixels
};

export type OoxmlSecurityErrorCode =
  | "FILE_NOT_FOUND"
  | "FILE_EMPTY"
  | "FILE_TOO_LARGE"
  | "CANCELLED"
  | "ENCRYPTED_OR_LEGACY_BINARY"
  | "UNSUPPORTED_FILE_TYPE"
  | "INVALID_ZIP_ARCHIVE"
  | "ZIP_ENTRY_LIMIT_EXCEEDED"
  | "ZIP_INVALID_OR_TRAVERSAL_PATH"
  | "ZIP_DUPLICATE_ENTRY_PATH"
  | "ZIP_ENTRY_DECOMPRESSED_LIMIT_EXCEEDED"
  | "ZIP_TOTAL_DECOMPRESSED_LIMIT_EXCEEDED"
  | "MISSING_REQUIRED_PART"
  | "XML_DTD_OR_ENTITY_FORBIDDEN"
  | "XML_MALFORMED"
  | "XML_TOO_LARGE";

export class OoxmlSecurityError extends Error {
  constructor(
    public readonly code: OoxmlSecurityErrorCode,
    message: string
  ) {
    super(message);
    this.name = "OoxmlSecurityError";
  }
}

export type DetectedContainerKind = "pdf" | "docx" | "pptx";

export interface MagicFormatDetectionResult {
  detectedKind: DetectedContainerKind;
  mimeType:
    | "application/pdf"
    | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    | "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  fileExtension: string;
  extensionMatchesContent: boolean;
  warnings: string[];
}

export interface OoxmlRelationship {
  id: string;
  type: string;
  target: string;
  targetMode: "Internal" | "External";
  resolvedPartPath: string | null;
}

export interface BoundedOoxmlPackage {
  filePath: string;
  filename: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  entryCount: number;
  totalDecompressedBytes: number;
  entries: Map<string, Buffer>;
  warnings: string[];
}

export interface InspectedImageMetadata {
  mimeType: string;
  widthPx: number | null;
  heightPx: number | null;
  pixelCount: number | null;
  supportedForMultimodalVision: boolean;
  exceedsPixelLimit: boolean;
  exceedsByteLimit: boolean;
  extensionMatchesMagic: boolean;
  warnings: string[];
}

/**
 * Normalizes and strictly validates a ZIP archive entry path.
 * Blocks path traversal (".."), leading slashes, Windows drive letters, backslashes, and NUL bytes.
 */
export function validateAndNormalizeZipEntryPath(rawPath: string): string {
  if (!rawPath || rawPath.length === 0) {
    throw new OoxmlSecurityError("ZIP_INVALID_OR_TRAVERSAL_PATH", "Empty ZIP entry path rejected.");
  }
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new OoxmlSecurityError(
      "ZIP_INVALID_OR_TRAVERSAL_PATH",
      `Invalid characters (NUL or backslash) in ZIP entry path "${rawPath}".`
    );
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new OoxmlSecurityError(
      "ZIP_INVALID_OR_TRAVERSAL_PATH",
      `Absolute path rejected in ZIP archive: "${rawPath}".`
    );
  }
  const segments = rawPath.split("/");
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (seg === "..") {
      throw new OoxmlSecurityError(
        "ZIP_INVALID_OR_TRAVERSAL_PATH",
        `Path traversal ("..") rejected in ZIP archive: "${rawPath}".`
      );
    }
    if (seg === "." || seg === "") continue;
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new OoxmlSecurityError(
      "ZIP_INVALID_OR_TRAVERSAL_PATH",
      `ZIP entry path resolved to empty root: "${rawPath}".`
    );
  }
  return cleanSegments.join("/");
}

/**
 * Resolves an internal OOXML relationship Target relative to its owner part path
 * (e.g. owner "ppt/slides/slide1.xml" + target "../media/image1.png" -> "ppt/media/image1.png").
 * Rejects any path escaping package root.
 */
export function resolveOoxmlTargetPath(ownerPartPath: string, target: string): string {
  const cleanTarget = target.split("#")[0]!.trim();
  if (!cleanTarget || cleanTarget.includes("\\") || cleanTarget.includes("\0")) {
    throw new OoxmlSecurityError(
      "ZIP_INVALID_OR_TRAVERSAL_PATH",
      `Invalid OOXML relationship target "${target}" from "${ownerPartPath}".`
    );
  }
  const baseDir = cleanTarget.startsWith("/") ? "" : path.posix.dirname(ownerPartPath);
  const combined = cleanTarget.startsWith("/")
    ? cleanTarget.slice(1)
    : baseDir === "."
      ? cleanTarget
      : `${baseDir}/${cleanTarget}`;
  const normalized = path.posix.normalize(combined);
  if (normalized.startsWith("..") || normalized.startsWith("/") || normalized === ".") {
    throw new OoxmlSecurityError(
      "ZIP_INVALID_OR_TRAVERSAL_PATH",
      `OOXML relationship target "${target}" from "${ownerPartPath}" escapes package root.`
    );
  }
  return normalized;
}

/**
 * Streaming bounded ZIP extractor using fflate.Unzip + UnzipInflate.
 * Counts ACTUAL inflated bytes chunk-by-chunk (never trusting ZIP header metadata),
 * rejects duplicate paths, traversal, entry-count excess, and never writes entries to disk.
 */
export function openBoundedOoxmlPackage(
  filePath: string,
  limits: Partial<OoxmlSecurityLimits> = {},
  abortSignal?: AbortSignal
): BoundedOoxmlPackage {
  const cfg: OoxmlSecurityLimits = { ...DEFAULT_OOXML_SECURITY_LIMITS, ...limits };
  if (abortSignal?.aborted) {
    throw new OoxmlSecurityError("CANCELLED", "Operation cancelled before opening OOXML archive.");
  }
  if (!fs.existsSync(filePath)) {
    throw new OoxmlSecurityError("FILE_NOT_FOUND", `Input file not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new OoxmlSecurityError("FILE_EMPTY", `Input file is empty or not a regular file: ${filePath}`);
  }
  if (stat.size > cfg.maxFileSizeBytes) {
    throw new OoxmlSecurityError(
      "FILE_TOO_LARGE",
      `Input file exceeds size limit (${stat.size} > ${cfg.maxFileSizeBytes} bytes).`
    );
  }

  const rawBuf = fs.readFileSync(filePath);
  const fileHashSha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");

  // Check OLE2 Compound File Binary header (encrypted OOXML or legacy binary .doc/.ppt)
  if (
    rawBuf.length >= 8 &&
    rawBuf[0] === 0xd0 &&
    rawBuf[1] === 0xcf &&
    rawBuf[2] === 0x11 &&
    rawBuf[3] === 0xe0 &&
    rawBuf[4] === 0xa1 &&
    rawBuf[5] === 0xb1 &&
    rawBuf[6] === 0x1a &&
    rawBuf[7] === 0xe1
  ) {
    const asciiScan = rawBuf.toString("latin1");
    const looksEncrypted =
      asciiScan.includes("EncryptedPackage") ||
      asciiScan.includes("EncryptionInfo") ||
      rawBuf.toString("utf16le").includes("EncryptedPackage");
    throw new OoxmlSecurityError(
      "ENCRYPTED_OR_LEGACY_BINARY",
      looksEncrypted
        ? "Encrypted/password-protected OOXML document detected (OLE2 EncryptedPackage); cannot extract without decryption."
        : "Legacy binary Microsoft Office format (OLE2 .doc/.ppt) detected; only modern OOXML (.docx/.pptx) is supported."
    );
  }

  // Verify ZIP local-file magic bytes (PK\x03\x04)
  if (
    rawBuf.length < 4 ||
    rawBuf[0] !== 0x50 ||
    rawBuf[1] !== 0x4b ||
    rawBuf[2] !== 0x03 ||
    rawBuf[3] !== 0x04
  ) {
    throw new OoxmlSecurityError(
      "INVALID_ZIP_ARCHIVE",
      "Input file does not start with valid ZIP local-file magic bytes (PK\\x03\\x04)."
    );
  }

  const entries = new Map<string, Buffer>();
  const seenLowerPaths = new Set<string>();
  const warnings: string[] = [];
  let entryCount = 0;
  let totalActualBytes = 0;
  let fatalErr: Error | null = null;

  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.register(UnzipPassThrough);

  uz.onfile = (file) => {
    if (fatalErr) return;
    if (abortSignal?.aborted) {
      fatalErr = new OoxmlSecurityError("CANCELLED", "OOXML archive extraction cancelled via AbortSignal.");
      return;
    }

    // Ignore explicit directory marker entries (trailing '/')
    if (file.name.endsWith("/")) {
      return;
    }

    entryCount += 1;
    if (entryCount > cfg.maxZipEntries) {
      fatalErr = new OoxmlSecurityError(
        "ZIP_ENTRY_LIMIT_EXCEEDED",
        `ZIP archive exceeds maxZipEntries limit (${entryCount} > ${cfg.maxZipEntries}).`
      );
      return;
    }

    let normalizedPath: string;
    try {
      normalizedPath = validateAndNormalizeZipEntryPath(file.name);
    } catch (e) {
      fatalErr = e instanceof Error ? e : new Error(String(e));
      return;
    }

    const lowerKey = normalizedPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      fatalErr = new OoxmlSecurityError(
        "ZIP_DUPLICATE_ENTRY_PATH",
        `Duplicate ZIP entry path detected ("${normalizedPath}"); rejecting potentially ambiguous archive.`
      );
      return;
    }
    seenLowerPaths.add(lowerKey);

    const chunks: Uint8Array[] = [];
    let entryActualBytes = 0;

    file.ondata = (err, chunk, final) => {
      if (fatalErr) return;
      if (abortSignal?.aborted) {
        fatalErr = new OoxmlSecurityError("CANCELLED", "OOXML entry decompression cancelled.");
        return;
      }
      if (err) {
        fatalErr = new OoxmlSecurityError(
          "INVALID_ZIP_ARCHIVE",
          `Corrupted compressed stream in "${normalizedPath}": ${err.message}`
        );
        return;
      }
      if (chunk && chunk.byteLength > 0) {
        entryActualBytes += chunk.byteLength;
        totalActualBytes += chunk.byteLength;
        if (entryActualBytes > cfg.maxEntryDecompressedBytes) {
          fatalErr = new OoxmlSecurityError(
            "ZIP_ENTRY_DECOMPRESSED_LIMIT_EXCEEDED",
            `Entry "${normalizedPath}" actual decompressed bytes (${entryActualBytes}) exceed per-entry limit (${cfg.maxEntryDecompressedBytes}).`
          );
          return;
        }
        if (totalActualBytes > cfg.maxTotalDecompressedBytes) {
          fatalErr = new OoxmlSecurityError(
            "ZIP_TOTAL_DECOMPRESSED_LIMIT_EXCEEDED",
            `Total actual decompressed bytes (${totalActualBytes}) exceed archive limit (${cfg.maxTotalDecompressedBytes}).`
          );
          return;
        }
        chunks.push(chunk);
      }
      if (final && !fatalErr) {
        entries.set(normalizedPath, Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
      }
    };

    try {
      file.start();
    } catch (e) {
      fatalErr = new OoxmlSecurityError(
        "INVALID_ZIP_ARCHIVE",
        `Failed to start streaming inflate for "${normalizedPath}": ${e instanceof Error ? e.message : String(e)}`
      );
    }
  };

  // Feed in 64 KB chunks so abortSignal and streaming byte caps trigger promptly
  const CHUNK_SIZE = 64 * 1024;
  try {
    for (let offset = 0; offset < rawBuf.length; offset += CHUNK_SIZE) {
      if (fatalErr) throw fatalErr;
      if (abortSignal?.aborted) {
        throw new OoxmlSecurityError("CANCELLED", "OOXML archive reading cancelled via AbortSignal.");
      }
      const end = Math.min(rawBuf.length, offset + CHUNK_SIZE);
      const isFinal = end >= rawBuf.length;
      uz.push(rawBuf.subarray(offset, end), isFinal);
    }
  } catch (e) {
    entries.clear();
    if (e instanceof OoxmlSecurityError) throw e;
    if (fatalErr) throw fatalErr;
    throw new OoxmlSecurityError(
      "INVALID_ZIP_ARCHIVE",
      `Invalid or truncated ZIP archive: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  if (fatalErr) {
    entries.clear();
    throw fatalErr;
  }
  if (entries.size === 0) {
    throw new OoxmlSecurityError("INVALID_ZIP_ARCHIVE", "ZIP archive contains zero valid file entries.");
  }

  return {
    filePath,
    filename: path.basename(filePath),
    fileSizeBytes: stat.size,
    fileHashSha256,
    entryCount,
    totalDecompressedBytes: totalActualBytes,
    entries,
    warnings,
  };
}

/**
 * Strictly parses an OOXML XML part using @xmldom/xmldom@0.9.12.
 * - Rejects any DOCTYPE / ENTITY / ELEMENT / ATTLIST declaration before parsing (blocks XXE & entity expansion).
 * - Rejects malformed XML via strict onError handler.
 */
export function parseSafeXml(
  xmlBuffer: Buffer,
  partPath: string,
  maxXmlBytes = DEFAULT_OOXML_SECURITY_LIMITS.maxXmlBytes
): XmlDocument {
  if (xmlBuffer.length > maxXmlBytes) {
    throw new OoxmlSecurityError(
      "XML_TOO_LARGE",
      `XML part "${partPath}" exceeds maxXmlBytes (${xmlBuffer.length} > ${maxXmlBytes}).`
    );
  }
  const xmlText = xmlBuffer.toString("utf8").replace(/^\uFEFF/, "");
  if (xmlText.trim().length === 0) {
    throw new OoxmlSecurityError("XML_MALFORMED", `XML part "${partPath}" is empty.`);
  }

  // Strictly block DTDs and entity declarations (XXE / Billion Laughs)
  if (/<!\s*(DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i.test(xmlText)) {
    throw new OoxmlSecurityError(
      "XML_DTD_OR_ENTITY_FORBIDDEN",
      `Forbidden DTD or XML entity declaration detected in "${partPath}"; rejecting document.`
    );
  }

  const parseErrors: string[] = [];
  const parser = new DOMParser({
    onError: (level, msg) => {
      if (level === "error" || level === "fatalError") {
        parseErrors.push(`${level}: ${String(msg)}`);
      }
    },
  });

  let doc: XmlDocument;
  try {
    doc = parser.parseFromString(xmlText, "application/xml");
  } catch (err) {
    throw new OoxmlSecurityError(
      "XML_MALFORMED",
      `Malformed XML in "${partPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (parseErrors.length > 0 || !doc || !doc.documentElement) {
    throw new OoxmlSecurityError(
      "XML_MALFORMED",
      `Malformed XML in "${partPath}": ${parseErrors.join("; ") || "missing root documentElement"}`
    );
  }
  return doc;
}

/**
 * Parses an OOXML .rels file and records any TargetMode="External" relationships without ever fetching them.
 */
export function parseOoxmlRelationships(
  pkg: BoundedOoxmlPackage,
  ownerPartPath: string,
  relsPartPath: string,
  warningsOut: string[]
): Map<string, OoxmlRelationship> {
  const map = new Map<string, OoxmlRelationship>();
  const buf = pkg.entries.get(relsPartPath);
  if (!buf) return map;

  const doc = parseSafeXml(buf, relsPartPath);
  const relEls = getElementsByLocalName(doc.documentElement, "Relationship");
  for (const el of relEls) {
    const id = el.getAttribute("Id")?.trim() ?? "";
    const type = el.getAttribute("Type")?.trim() ?? "";
    const target = el.getAttribute("Target")?.trim() ?? "";
    const rawMode = el.getAttribute("TargetMode")?.trim() ?? "Internal";
    if (!id) continue;

    if (rawMode.toLowerCase() === "external" || /^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
      warningsOut.push(
        `Blocked external OOXML relationship in "${relsPartPath}" (rId=${id}, type=${path.posix.basename(type)}, target="${target.slice(0, 80)}"): external resources are never fetched.`
      );
      map.set(id, {
        id,
        type,
        target,
        targetMode: "External",
        resolvedPartPath: null,
      });
      continue;
    }

    let resolved: string | null = null;
    try {
      resolved = resolveOoxmlTargetPath(ownerPartPath, target);
    } catch (err) {
      warningsOut.push(
        `Rejected invalid relationship path in "${relsPartPath}" (rId=${id}): ${err instanceof Error ? err.message : String(err)}`
      );
      resolved = null;
    }

    map.set(id, {
      id,
      type,
      target,
      targetMode: "Internal",
      resolvedPartPath: resolved,
    });
  }
  return map;
}

/**
 * Verifies actual container format using magic bytes & OOXML package parts (never trusting extension alone).
 */
export function detectDocumentFormatFromBytes(
  filePath: string,
  limits: Partial<OoxmlSecurityLimits> = {},
  abortSignal?: AbortSignal
): {
  detection: MagicFormatDetectionResult;
  ooxmlPackage?: BoundedOoxmlPackage;
} {
  if (!fs.existsSync(filePath)) {
    throw new OoxmlSecurityError("FILE_NOT_FOUND", `Input file not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new OoxmlSecurityError("FILE_EMPTY", `Input file is empty: ${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();
  const fd = fs.openSync(filePath, "r");
  const head = Buffer.alloc(Math.min(stat.size, 1024));
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }

  const warnings: string[] = [];
  if (head.toString("latin1").includes("%PDF-")) {
    const extensionMatchesContent = ext === ".pdf";
    if (!extensionMatchesContent) {
      warnings.push(`File extension "${ext || "(none)"}" does not match verified PDF magic header (%PDF-).`);
    }
    return {
      detection: {
        detectedKind: "pdf",
        mimeType: "application/pdf",
        fileExtension: ext,
        extensionMatchesContent,
        warnings,
      },
    };
  }

  // Try bounded OOXML ZIP package inspection (also catches OLE2 encrypted/legacy binary cleanly)
  const pkg = openBoundedOoxmlPackage(filePath, limits, abortSignal);
  if (!pkg.entries.has("[Content_Types].xml")) {
    throw new OoxmlSecurityError(
      "MISSING_REQUIRED_PART",
      'ZIP archive is missing required OOXML manifest "[Content_Types].xml" (not a valid DOCX/PPTX package).'
    );
  }
  // Parse [Content_Types].xml strictly to validate XML well-formedness & DTD absence
  parseSafeXml(pkg.entries.get("[Content_Types].xml")!, "[Content_Types].xml");

  const hasWordDoc = pkg.entries.has("word/document.xml");
  const hasPptPres = pkg.entries.has("ppt/presentation.xml");

  if (hasWordDoc && !hasPptPres) {
    const extensionMatchesContent = ext === ".docx";
    if (!extensionMatchesContent) {
      warnings.push(
        `File extension "${ext || "(none)"}" does not match verified OOXML Word content (word/document.xml present).`
      );
    }
    return {
      detection: {
        detectedKind: "docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileExtension: ext,
        extensionMatchesContent,
        warnings,
      },
      ooxmlPackage: pkg,
    };
  }

  if (hasPptPres && !hasWordDoc) {
    const extensionMatchesContent = ext === ".pptx";
    if (!extensionMatchesContent) {
      warnings.push(
        `File extension "${ext || "(none)"}" does not match verified OOXML PowerPoint content (ppt/presentation.xml present).`
      );
    }
    return {
      detection: {
        detectedKind: "pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        fileExtension: ext,
        extensionMatchesContent,
        warnings,
      },
      ooxmlPackage: pkg,
    };
  }

  throw new OoxmlSecurityError(
    "UNSUPPORTED_FILE_TYPE",
    "ZIP/OOXML package is neither a valid DOCX (missing word/document.xml) nor PPTX (missing ppt/presentation.xml)."
  );
}

/**
 * Verifies embedded image MIME type & dimensions directly from binary magic headers
 * (never trusting archive filename extension alone).
 */
export function inspectEmbeddedImageBytes(
  buf: Buffer,
  mediaPartPath: string,
  limits: Partial<OoxmlSecurityLimits> = {}
): InspectedImageMetadata {
  const cfg: OoxmlSecurityLimits = { ...DEFAULT_OOXML_SECURITY_LIMITS, ...limits };
  const ext = path.posix.extname(mediaPartPath).toLowerCase();
  const warnings: string[] = [];

  let mimeType = "application/octet-stream";
  let widthPx: number | null = null;
  let heightPx: number | null = null;
  let supportedForMultimodalVision = false;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at bytes 16..23
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    mimeType = "image/png";
    widthPx = buf.readUInt32BE(16);
    heightPx = buf.readUInt32BE(20);
    supportedForMultimodalVision = true;
  } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    // JPEG: scan SOF0/SOF1/SOF2 markers
    mimeType = "image/jpeg";
    supportedForMultimodalVision = true;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        heightPx = buf.readUInt16BE(i + 5);
        widthPx = buf.readUInt16BE(i + 7);
        break;
      }
      i += 2 + len;
    }
  } else if (
    buf.length >= 10 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    mimeType = "image/gif";
    widthPx = buf.readUInt16LE(6);
    heightPx = buf.readUInt16LE(8);
    supportedForMultimodalVision = true;
  } else if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    mimeType = "image/webp";
    supportedForMultimodalVision = true;
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      widthPx = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      heightPx = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      widthPx = buf.readUInt16LE(26) & 0x3fff;
      heightPx = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      widthPx = 1 + (((b1 & 0x3f) << 8) | b0);
      heightPx = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    }
  } else if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(buf.subarray(8, 12).toString("ascii"))
  ) {
    const brand = buf.subarray(8, 12).toString("ascii");
    mimeType = brand === "mif1" || brand === "msf1" ? "image/heif" : "image/heic";
    supportedForMultimodalVision = true;
  } else if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    mimeType = "image/bmp";
    widthPx = buf.readInt32LE(18);
    heightPx = Math.abs(buf.readInt32LE(22));
    // BMP requires explicit derived PNG conversion before Gemini dispatch (original preserved untouched)
    supportedForMultimodalVision = false;
  } else if (
    buf.length >= 44 &&
    buf.readUInt32LE(0) === 1 &&
    buf.readUInt32LE(40) === 0x464d4520
  ) {
    mimeType = "image/x-emf";
    supportedForMultimodalVision = false;
    warnings.push(`Embedded EMF vector metafile ("${mediaPartPath}") cannot be processed directly as raster image; PDF-export fallback recommended.`);
  } else if (buf.length >= 4 && buf.readUInt32LE(0) === 0x9ac6cdd7) {
    mimeType = "image/x-wmf";
    supportedForMultimodalVision = false;
    warnings.push(`Embedded WMF metafile ("${mediaPartPath}") is unsupported for direct raster vision; PDF-export fallback recommended.`);
  } else if (buf.subarray(0, Math.min(buf.length, 256)).toString("utf8").includes("<svg")) {
    mimeType = "image/svg+xml";
    supportedForMultimodalVision = false;
    warnings.push(`Embedded SVG ("${mediaPartPath}") requires rasterization or PDF export before multimodal vision.`);
  } else if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    mimeType = "image/tiff";
    supportedForMultimodalVision = false;
    warnings.push(`Embedded TIFF ("${mediaPartPath}") is not directly submitted to multimodal vision without conversion.`);
  } else {
    warnings.push(`Unrecognized binary media magic header in "${mediaPartPath}".`);
  }

  const expectedExtByMime: Record<string, string[]> = {
    "image/png": [".png"],
    "image/jpeg": [".jpg", ".jpeg"],
    "image/gif": [".gif"],
    "image/webp": [".webp"],
    "image/heic": [".heic"],
    "image/heif": [".heif"],
    "image/bmp": [".bmp"],
    "image/x-emf": [".emf"],
    "image/x-wmf": [".wmf"],
    "image/svg+xml": [".svg"],
    "image/tiff": [".tif", ".tiff"],
  };
  const allowedExts = expectedExtByMime[mimeType];
  const extensionMatchesMagic = allowedExts ? allowedExts.includes(ext) : false;
  if (allowedExts && !extensionMatchesMagic) {
    warnings.push(
      `Embedded media extension "${ext}" does not match verified magic MIME type "${mimeType}" in "${mediaPartPath}".`
    );
  }

  const pixelCount =
    widthPx !== null && heightPx !== null ? widthPx * heightPx : null;
  const exceedsPixelLimit = pixelCount !== null && pixelCount > cfg.maxImagePixels;
  const exceedsByteLimit = buf.length > cfg.maxImageBytes;

  if (exceedsPixelLimit) {
    warnings.push(
      `Embedded image "${mediaPartPath}" exceeds pixel limit (${widthPx}x${heightPx} = ${pixelCount} > ${cfg.maxImagePixels}).`
    );
  }
  if (exceedsByteLimit) {
    warnings.push(
      `Embedded image "${mediaPartPath}" exceeds byte limit (${buf.length} > ${cfg.maxImageBytes}).`
    );
  }

  return {
    mimeType,
    widthPx,
    heightPx,
    pixelCount,
    supportedForMultimodalVision:
      supportedForMultimodalVision && !exceedsPixelLimit && !exceedsByteLimit,
    exceedsPixelLimit,
    exceedsByteLimit,
    extensionMatchesMagic,
    warnings,
  };
}

/** Namespace-safe DOM traversal helper matching element localName cleanly. */
export function getElementsByLocalName(root: XmlElement | XmlDocument | null, localName: string): XmlElement[] {
  if (!root) return [];
  const results: XmlElement[] = [];
  const visit = (node: NodeLike | null) => {
    if (!node) return;
    if (node.nodeType === 1) {
      const el = node as unknown as XmlElement;
      const ln = el.localName || el.nodeName.split(":").pop();
      if (ln === localName) results.push(el);
    }
    const children = node.childNodes;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        visit(children.item(i) as unknown as NodeLike);
      }
    }
  };
  visit(root as unknown as NodeLike);
  return results;
}

export function getDirectChildElements(el: XmlElement | null, localName?: string): XmlElement[] {
  if (!el || !el.childNodes) return [];
  const out: XmlElement[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes.item(i);
    if (child && child.nodeType === 1) {
      const ce = child as unknown as XmlElement;
      const ln = ce.localName || ce.nodeName.split(":").pop();
      if (!localName || ln === localName) out.push(ce);
    }
  }
  return out;
}

export function getAttrByLocalName(el: XmlElement | null, localName: string): string | null {
  if (!el || !el.attributes) return null;
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes.item(i);
    if (!attr) continue;
    const ln = attr.localName || attr.name.split(":").pop();
    if (ln === localName) return attr.value;
  }
  return null;
}

interface NodeLike {
  nodeType: number;
  childNodes?: { length: number; item(i: number): unknown };
}
