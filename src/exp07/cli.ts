import path from "node:path";
import type { ExtractionApproach } from "../exp06/schema.js";
import { ingestDocumentHybrid } from "../exp08/office-pipeline.js";
import type { IngestionMode } from "./schema.js";

interface CliOptions {
  file: string;
  mode: IngestionMode;
  outDir: string;
  approach: ExtractionApproach;
  promptVersion?: "exp07-prompt-v2" | "exp06-prompt-v1";
  denseThreshold: number | null;
  includeUncertain: boolean;
  contextForUncaptionedOnly: boolean;
  maxRequests: number;
  replaySource: string;
  timeoutMs: number;
}

function printUsage(): void {
  console.log(
    [
      "Usage: node dist/exp07/cli.js --file <path.pdf|path.docx|path.pptx> [options]",
      "",
      "Options:",
      "  --file <path>               Input document path (.pdf, .docx, or .pptx; required)",
      "  --mode <mode>               native-only | mock-hybrid | recorded-replay (default: native-only)",
      "  --out <dir>                 Output directory (default: outputs/exp07)",
      "  --approach <approach>       B-crop-only | C-crop-plus-context | A-full-page (default: B-crop-only)",
      "  --prompt-version <ver>      exp07-prompt-v2 | exp06-prompt-v1 (default: v2 for mock, v1 for replay)",
      "  --dense-threshold <N>       Provisional dense-page escalation threshold (default: disabled)",
      "  --exclude-uncertain         Exclude 'uncertain' visual regions (default: conservatively retained)",
      "  --context-uncaptioned       Attach nearby native context only for uncaptioned regions",
      "  --max-requests <N>          Max bounded visual jobs per document (default: 30)",
      "  --replay-source <path>      Recorded EXP-06 live results path (default: outputs/exp06/live-results.json)",
      "  --timeout-ms <ms>           Per-request timeout ms (default: 30000)",
    ].join("\n")
  );
}

function parseArgs(argv: string[]): CliOptions {
  let file = "";
  let mode: IngestionMode = "native-only";
  let outDir = "outputs/exp07";
  let approach: ExtractionApproach = "B-crop-only";
  let promptVersion: "exp07-prompt-v2" | "exp06-prompt-v1" | undefined;
  let denseThreshold: number | null = null;
  let includeUncertain = true;
  let contextForUncaptionedOnly = false;
  let maxRequests = 30;
  let replaySource = "outputs/exp06/live-results.json";
  let timeoutMs = 30_000;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") {
      printUsage();
      process.exit(0);
    } else if (a === "--file" && argv[i + 1]) {
      file = argv[++i]!;
    } else if (a === "--mode" && argv[i + 1]) {
      const m = argv[++i]!;
      if (m === "live") {
        throw new Error(
          'Live Gemini execution is gated and not authorized in EXP-07/EXP-08. Use --mode native-only | mock-hybrid | recorded-replay.'
        );
      }
      if (m === "native-only" || m === "mock-hybrid" || m === "recorded-replay") {
        mode = m;
      } else {
        throw new Error(`Invalid --mode "${m}". Expected native-only | mock-hybrid | recorded-replay.`);
      }
    } else if (a === "--out" && argv[i + 1]) {
      outDir = argv[++i]!;
    } else if (a === "--approach" && argv[i + 1]) {
      const ap = argv[++i]!;
      if (ap === "A-full-page" || ap === "B-crop-only" || ap === "C-crop-plus-context") {
        approach = ap;
      } else {
        throw new Error(`Invalid --approach "${ap}".`);
      }
    } else if (a === "--prompt-version" && argv[i + 1]) {
      const pv = argv[++i]!;
      if (pv === "exp07-prompt-v2" || pv === "exp06-prompt-v1") {
        promptVersion = pv;
      } else {
        throw new Error(`Invalid --prompt-version "${pv}".`);
      }
    } else if (a === "--dense-threshold" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (!Number.isInteger(n) || n < 2) {
        throw new Error(`Invalid --dense-threshold "${n}". Must be an integer >= 2.`);
      }
      denseThreshold = n;
    } else if (a === "--exclude-uncertain") {
      includeUncertain = false;
    } else if (a === "--context-uncaptioned") {
      contextForUncaptionedOnly = true;
    } else if (a === "--max-requests" && argv[i + 1]) {
      maxRequests = Number(argv[++i]!);
    } else if (a === "--replay-source" && argv[i + 1]) {
      replaySource = argv[++i]!;
    } else if (a === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]!);
    }
  }

  if (!file) {
    printUsage();
    throw new Error("Missing required --file <path.pdf|path.docx|path.pptx> argument.");
  }

  return {
    file,
    mode,
    outDir,
    approach,
    promptVersion,
    denseThreshold,
    includeUncertain,
    contextForUncaptionedOnly,
    maxRequests,
    replaySource,
    timeoutMs,
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const res = await ingestDocumentHybrid(path.resolve(opts.file), {
    mode: opts.mode,
    outputDir: opts.outDir,
    routingConfig: {
      defaultLocalizedApproach: opts.approach,
      densePageRegionThreshold: opts.denseThreshold,
      includeUncertainRegions: opts.includeUncertain,
      enableContextForUncaptionedOnly: opts.contextForUncaptionedOnly,
    },
    promptVersion: opts.promptVersion,
    maxVisualRequests: opts.maxRequests,
    replaySourcePath: opts.replaySource,
    requestTimeoutMs: opts.timeoutMs,
    writeOutputs: true,
  });

  const d = res.document;
  const m = d.metrics;
  const unitSummary =
    d.physicalPageCount !== null
      ? `pages=${d.physicalPageCount}`
      : d.slideCount !== undefined
        ? `slides=${d.slideCount}`
        : `bodyElements=${d.docxBodyElementCount ?? 0}`;
  console.log(`\n=== EXP-07/08 Unified Hybrid Ingestion Summary ===`);
  console.log(`Document:     ${d.originalFilename} (id=${d.documentId}, format=${d.documentFormat}, ${unitSummary})`);
  console.log(`Mode:         ${d.executionMode} | Status: ${d.extractionStatus.toUpperCase()}`);
  console.log(`Reasons:      ${d.statusReasons.join(" | ")}`);
  console.log(
    `Metrics:      native=${m.nativeExtractionDurationMs}ms | provider=${m.providerExecutionDurationMs}ms | total=${m.totalDurationMs}ms`
  );
  console.log(
    `Blocks:       native=${m.nativeBlockCount} | totalOrdered=${d.orderedBlocks.length} | assets=${m.associatedAssetCount} (missing=${m.missingAssetCount})`
  );
  console.log(
    `Visuals:      candidates=${m.visualCandidateCount} | resolved=${m.resolvedVisualCount} (replay=${m.replayResultCount}, mock=${m.mockResultCount}) | unresolved=${m.unresolvedVisualCount} | decoSuppressed=${m.decorativeSuppressedCount}`
  );
  console.log(
    `Dedup:        deduplicatedLines=${m.deduplicatedTextLineCount} | retainedVisualLines=${m.retainedVisualTextLineCount}`
  );
  if (m.historicalReplayedUsage) {
    const h = m.historicalReplayedUsage;
    console.log(
      `Replay Hist:  ${h.replayedEntryCount} historical live calls (${h.historicalTotalTokens} tokens, RM${h.historicalEstimatedCostMyr.toFixed(6)}); newLiveApiCalls=0, currentRunCost=RM0.00`
    );
  }
  console.log(`Outputs:      ${res.documentOutputPath}`);
  console.log(`Asset Manif:  ${res.assetManifestOutputPath}`);
}

main().catch((err) => {
  console.error(`[EXP-07 ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
