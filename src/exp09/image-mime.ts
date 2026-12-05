import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { SupportedGeminiImageMime } from "../exp06/provider.js";
import type { DerivedImageRecord } from "../exp07/schema.js";
import {
  DEFAULT_OOXML_SECURITY_LIMITS,
  inspectEmbeddedImageBytes,
  type InspectedImageMetadata,
} from "../exp08/ooxml-security.js";

export const DIRECT_GEMINI_IMAGE_MIMES = new Set<SupportedGeminiImageMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
]);

/** Raster formats that can be safely normalized to derived static PNG while preserving original asset untouched. */
export const CONVERTIBLE_RASTER_MIMES = new Set<string>(["image/gif", "image/bmp"]);

export interface PrepareProviderImageOptions {
  imagePath: string;
  /** Optional asset root directory so derivedRelativePath stays relative to the asset root. */
  assetRootDir?: string;
  /** Optional declared/expected MIME type; validated against actual magic bytes (never blindly trusted). */
  declaredMimeType?: string;
  maxImageBytes?: number;
  maxImagePixels?: number;
  allowSafeRasterConversion?: boolean;
}

export interface PreparedProviderImageResult {
  ok: boolean;
  rejectionCode?:
    | "missing-visual-asset"
    | "unsupported-media-format"
    | "oversized-image"
    | "preflight-rejected";
  rejectionReason?: string;
  originalMimeType: string;
  originalImageSha256: string;
  originalEncodedBytes: number;
  originalWidthPx: number | null;
  originalHeightPx: number | null;
  /** Verified MIME sent to Gemini (either original direct MIME or derived "image/png"). */
  providerMimeType: SupportedGeminiImageMime | null;
  providerImageBuffer: Buffer | null;
  providerImageSha256: string | null;
  providerWidthPx: number | null;
  providerHeightPx: number | null;
  providerEncodedBytes: number;
  /** Non-null ONLY when a derived PNG was generated; original file remains untouched. */
  derivedImage: DerivedImageRecord | null;
  inspected: InspectedImageMetadata | null;
  warnings: string[];
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Counts GIF image-descriptor frames conservatively to warn on animated GIFs. */
function countGifFramesApprox(buf: Buffer): number {
  let frames = 0;
  for (let i = 13; i + 9 < buf.length; i++) {
    // Graphic Control Extension introducer: 0x21 0xF9 0x04
    if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) {
      frames += 1;
    }
  }
  return Math.max(1, frames);
}

/**
 * Validates actual image bytes against magic headers and dimensions, enforces byte and pixel limits
 * BEFORE any decoding, passes directly supported Gemini raster formats verbatim, and optionally
 * produces a separately identified derived PNG for static BMP/GIF assets without modifying the original.
 * Never silently reinterprets unsupported formats (EMF, WMF, SVG, TIFF, or spoofed non-images).
 */
export async function validateAndPrepareProviderImage(
  options: PrepareProviderImageOptions
): Promise<PreparedProviderImageResult> {
  const maxBytes = options.maxImageBytes ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImageBytes;
  const maxPixels = options.maxImagePixels ?? DEFAULT_OOXML_SECURITY_LIMITS.maxImagePixels;
  const allowConvert = options.allowSafeRasterConversion ?? true;
  const warnings: string[] = [];

  if (!options.imagePath || !fs.existsSync(options.imagePath)) {
    return {
      ok: false,
      rejectionCode: "missing-visual-asset",
      rejectionReason: `Image asset missing on disk: "${options.imagePath}".`,
      originalMimeType: "application/octet-stream",
      originalImageSha256: "",
      originalEncodedBytes: 0,
      originalWidthPx: null,
      originalHeightPx: null,
      providerMimeType: null,
      providerImageBuffer: null,
      providerImageSha256: null,
      providerWidthPx: null,
      providerHeightPx: null,
      providerEncodedBytes: 0,
      derivedImage: null,
      inspected: null,
      warnings,
    };
  }

  const stat = fs.statSync(options.imagePath);
  if (!stat.isFile() || stat.size === 0) {
    return {
      ok: false,
      rejectionCode: "preflight-rejected",
      rejectionReason: `Image asset is empty (0 bytes): "${options.imagePath}".`,
      originalMimeType: "application/octet-stream",
      originalImageSha256: "",
      originalEncodedBytes: 0,
      originalWidthPx: null,
      originalHeightPx: null,
      providerMimeType: null,
      providerImageBuffer: null,
      providerImageSha256: null,
      providerWidthPx: null,
      providerHeightPx: null,
      providerEncodedBytes: 0,
      derivedImage: null,
      inspected: null,
      warnings,
    };
  }

  if (stat.size > maxBytes) {
    return {
      ok: false,
      rejectionCode: "oversized-image",
      rejectionReason: `Image exceeds max encoded byte limit (${stat.size} > ${maxBytes} bytes).`,
      originalMimeType: "application/octet-stream",
      originalImageSha256: "",
      originalEncodedBytes: stat.size,
      originalWidthPx: null,
      originalHeightPx: null,
      providerMimeType: null,
      providerImageBuffer: null,
      providerImageSha256: null,
      providerWidthPx: null,
      providerHeightPx: null,
      providerEncodedBytes: 0,
      derivedImage: null,
      inspected: null,
      warnings,
    };
  }

  const rawBuf = fs.readFileSync(options.imagePath);
  const originalSha = sha256Hex(rawBuf);
  const inspected = inspectEmbeddedImageBytes(rawBuf, path.basename(options.imagePath), {
    maxImageBytes: maxBytes,
    maxImagePixels: maxPixels,
  });
  warnings.push(...inspected.warnings);

  if (
    options.declaredMimeType &&
    options.declaredMimeType.toLowerCase() !== inspected.mimeType.toLowerCase()
  ) {
    warnings.push(
      `Declared MIME "${options.declaredMimeType}" disagrees with magic-byte verified MIME "${inspected.mimeType}"; using verified byte signature.`
    );
  }

  if (inspected.exceedsPixelLimit) {
    return {
      ok: false,
      rejectionCode: "oversized-image",
      rejectionReason: `Image exceeds pixel limit (${inspected.widthPx}x${inspected.heightPx} = ${inspected.pixelCount} > ${maxPixels} px).`,
      originalMimeType: inspected.mimeType,
      originalImageSha256: originalSha,
      originalEncodedBytes: rawBuf.length,
      originalWidthPx: inspected.widthPx,
      originalHeightPx: inspected.heightPx,
      providerMimeType: null,
      providerImageBuffer: null,
      providerImageSha256: null,
      providerWidthPx: null,
      providerHeightPx: null,
      providerEncodedBytes: 0,
      derivedImage: null,
      inspected,
      warnings,
    };
  }

  // 1. Directly supported Gemini raster formats (pass original bytes unchanged with verified MIME)
  if (DIRECT_GEMINI_IMAGE_MIMES.has(inspected.mimeType as SupportedGeminiImageMime)) {
    const verifiedMime = inspected.mimeType as SupportedGeminiImageMime;
    return {
      ok: true,
      originalMimeType: inspected.mimeType,
      originalImageSha256: originalSha,
      originalEncodedBytes: rawBuf.length,
      originalWidthPx: inspected.widthPx,
      originalHeightPx: inspected.heightPx,
      providerMimeType: verifiedMime,
      providerImageBuffer: rawBuf,
      providerImageSha256: originalSha,
      providerWidthPx: inspected.widthPx,
      providerHeightPx: inspected.heightPx,
      providerEncodedBytes: rawBuf.length,
      derivedImage: null,
      inspected,
      warnings,
    };
  }

  // 2. Explicitly convertible static raster formats (GIF / BMP -> separately tracked derived PNG)
  if (allowConvert && CONVERTIBLE_RASTER_MIMES.has(inspected.mimeType)) {
    if (inspected.mimeType === "image/gif") {
      const frames = countGifFramesApprox(rawBuf);
      if (frames > 1) {
        warnings.push(
          `Animated GIF detected (~${frames} frames); derived PNG captures static first frame only.`
        );
      }
    }

    if (
      inspected.widthPx === null ||
      inspected.heightPx === null ||
      inspected.widthPx <= 0 ||
      inspected.heightPx <= 0
    ) {
      return {
        ok: false,
        rejectionCode: "unsupported-media-format",
        rejectionReason: `Cannot safely convert "${inspected.mimeType}" without verified positive header dimensions.`,
        originalMimeType: inspected.mimeType,
        originalImageSha256: originalSha,
        originalEncodedBytes: rawBuf.length,
        originalWidthPx: inspected.widthPx,
        originalHeightPx: inspected.heightPx,
        providerMimeType: null,
        providerImageBuffer: null,
        providerImageSha256: null,
        providerWidthPx: null,
        providerHeightPx: null,
        providerEncodedBytes: 0,
        derivedImage: null,
        inspected,
        warnings,
      };
    }

    let decodedImg: Awaited<ReturnType<typeof loadImage>>;
    try {
      decodedImg = await loadImage(rawBuf);
    } catch (err) {
      return {
        ok: false,
        rejectionCode: "unsupported-media-format",
        rejectionReason: `Failed to decode ${inspected.mimeType} for safe PNG conversion: ${err instanceof Error ? err.message : String(err)}`,
        originalMimeType: inspected.mimeType,
        originalImageSha256: originalSha,
        originalEncodedBytes: rawBuf.length,
        originalWidthPx: inspected.widthPx,
        originalHeightPx: inspected.heightPx,
        providerMimeType: null,
        providerImageBuffer: null,
        providerImageSha256: null,
        providerWidthPx: null,
        providerHeightPx: null,
        providerEncodedBytes: 0,
        derivedImage: null,
        inspected,
        warnings,
      };
    }

    const dw = decodedImg.width;
    const dh = decodedImg.height;
    if (dw <= 0 || dh <= 0 || dw * dh > maxPixels) {
      return {
        ok: false,
        rejectionCode: "oversized-image",
        rejectionReason: `Decoded ${inspected.mimeType} dimensions (${dw}x${dh} = ${dw * dh}) violate pixel limit (1..${maxPixels}).`,
        originalMimeType: inspected.mimeType,
        originalImageSha256: originalSha,
        originalEncodedBytes: rawBuf.length,
        originalWidthPx: inspected.widthPx,
        originalHeightPx: inspected.heightPx,
        providerMimeType: null,
        providerImageBuffer: null,
        providerImageSha256: null,
        providerWidthPx: null,
        providerHeightPx: null,
        providerEncodedBytes: 0,
        derivedImage: null,
        inspected,
        warnings,
      };
    }

    const canvas = createCanvas(dw, dh);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(decodedImg, 0, 0, dw, dh);
    const pngBuf = canvas.toBuffer("image/png");
    if (pngBuf.length > maxBytes) {
      return {
        ok: false,
        rejectionCode: "oversized-image",
        rejectionReason: `Derived PNG from ${inspected.mimeType} exceeds encoded byte limit (${pngBuf.length} > ${maxBytes} bytes).`,
        originalMimeType: inspected.mimeType,
        originalImageSha256: originalSha,
        originalEncodedBytes: rawBuf.length,
        originalWidthPx: inspected.widthPx,
        originalHeightPx: inspected.heightPx,
        providerMimeType: null,
        providerImageBuffer: null,
        providerImageSha256: null,
        providerWidthPx: null,
        providerHeightPx: null,
        providerEncodedBytes: 0,
        derivedImage: null,
        inspected,
        warnings,
      };
    }

    const derivedSha = sha256Hex(pngBuf);
    const parsedPath = path.parse(options.imagePath);
    const derivedAbsPath = path.join(parsedPath.dir, `${parsedPath.name}.derived.png`);
    fs.writeFileSync(derivedAbsPath, pngBuf);
    const derivedRelPath = options.assetRootDir
      ? path.relative(options.assetRootDir, derivedAbsPath).replace(/\\/g, "/")
      : path.basename(derivedAbsPath);

    const reason = `Converted ${inspected.mimeType} to static PNG for deterministic Gemini multimodal compatibility; original asset preserved intact.`;
    warnings.push(reason);

    return {
      ok: true,
      originalMimeType: inspected.mimeType,
      originalImageSha256: originalSha,
      originalEncodedBytes: rawBuf.length,
      originalWidthPx: inspected.widthPx,
      originalHeightPx: inspected.heightPx,
      providerMimeType: "image/png",
      providerImageBuffer: pngBuf,
      providerImageSha256: derivedSha,
      providerWidthPx: dw,
      providerHeightPx: dh,
      providerEncodedBytes: pngBuf.length,
      derivedImage: {
        derivedRelativePath: derivedRelPath,
        derivedMimeType: "image/png",
        derivedImageSha256: derivedSha,
        derivedPixelWidth: dw,
        derivedPixelHeight: dh,
        derivedEncodedBytes: pngBuf.length,
        transformation: "raster-transcode-to-png",
        sourceMimeType: inspected.mimeType,
        sourceImageSha256: originalSha,
        reason,
      },
      inspected,
      warnings,
    };
  }

  // 3. Strictly refuse unsupported/non-raster/unknown formats without silent reinterpretation
  return {
    ok: false,
    rejectionCode: "unsupported-media-format",
    rejectionReason: `Verified image format "${inspected.mimeType}" is unsupported for multimodal vision and will not be silently reinterpreted; PDF-export fallback recommended.`,
    originalMimeType: inspected.mimeType,
    originalImageSha256: originalSha,
    originalEncodedBytes: rawBuf.length,
    originalWidthPx: inspected.widthPx,
    originalHeightPx: inspected.heightPx,
    providerMimeType: null,
    providerImageBuffer: null,
    providerImageSha256: null,
    providerWidthPx: null,
    providerHeightPx: null,
    providerEncodedBytes: 0,
    derivedImage: null,
    inspected,
    warnings,
  };
}
