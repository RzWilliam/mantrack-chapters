#!/usr/bin/env node
/**
 * Mise à jour des infos MyAnimeList des séries (titres, statut, note, genres, thèmes…).
 *
 * À ne pas confondre avec update-chapters.ts, qui relève les chapitres. Les deux tournent
 * dans des workflows séparés et n'écrivent aucune colonne en commun.
 *
 * Manuel : npm run cron:refresh-metadata
 */

import { supabaseAdmin } from "../lib/supabaseAdmin";
import { writeRunSummary } from "../lib/runSummary";
import { buildMetadataSummary, isFailedRun, runMetadataRefresh } from "../metadata/run";
import { MetadataSource } from "../metadata/source";
import { MetadataStore } from "../metadata/store";

const BATCH_SIZE = Number(process.env.METADATA_BATCH_SIZE) || 1200;
const BUDGET_MS = 25 * 60_000;

async function main(): Promise<void> {
  // METADATA_API_URL ne sert qu'aux essais contre une fausse API.
  const source = new MetadataSource(process.env.METADATA_API_URL || undefined);
  const result = await runMetadataRefresh(source, new MetadataStore(supabaseAdmin), {
    batchSize: BATCH_SIZE,
    budgetMs: BUDGET_MS,
  });

  writeRunSummary(buildMetadataSummary(result));
  if (isFailedRun(result)) {
    console.log(`::error title=Metadata::${result.aborted ?? `${result.failures.length} of ${result.processed} series failed`}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("❌ Metadata refresh failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
