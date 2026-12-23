import { fmtMs } from "../lib/runSummary";
import { SourceError, type MetadataSource } from "./source";
import type { MetadataStore } from "./store";

/** Un passage de mise à jour des infos de séries. Séparé du script pour être testable. */

/**
 * Pannes d'affilée au-delà desquelles la source ou la base est tenue pour indisponible. Vaut
 * aussi pour les séries inconnues : une API déplacée répond 404 à tout (mesuré : 1 sur 1200).
 */
const MAX_CONSECUTIVE_FAILURES = 10;
/** Le job échoue à partir de ce nombre d'échecs, s'ils pèsent au moins cette part du lot. */
const ALERT_MIN_FAILURES = 10;
const ALERT_FAILURE_RATE = 0.2;
const MAX_LISTED = 30;

export interface MetadataRunOptions {
  batchSize: number;
  /** Plus aucune série n'est commencée après cette durée. */
  budgetMs: number;
}

export interface MetadataRunResult {
  due: number;
  processed: number;
  updated: number;
  gotGenres: number;
  linksRemoved: number;
  statusChanges: string[];
  adult: string[];
  notFound: number[];
  failures: { malId: number; message: string }[];
  /** Panne qui a interrompu le lot. */
  aborted: string | null;
  totalMs: number;
}

export async function runMetadataRefresh(
  source: Pick<MetadataSource, "getSeries">,
  store: Pick<MetadataStore, "listDue" | "save" | "markChecked">,
  options: MetadataRunOptions
): Promise<MetadataRunResult> {
  const startedAt = Date.now();
  const due = await store.listDue(options.batchSize);
  const result: MetadataRunResult = {
    due: due.length,
    processed: 0,
    updated: 0,
    gotGenres: 0,
    linksRemoved: 0,
    statusChanges: [],
    adult: [],
    notFound: [],
    failures: [],
    aborted: null,
    totalMs: 0,
  };
  let consecutiveFailures = 0;
  let consecutiveUnknown = 0;

  // Le lot est choisi par priorité, puis mélangé : une série en échec garde sa date et
  // revient au passage suivant. Dans l'ordre, dix séries fautives en tête suffiraient à
  // arrêter chaque passage avant les autres.
  for (const malId of shuffle(due)) {
    if (Date.now() - startedAt >= options.budgetMs) break;
    result.processed++;
    try {
      const series = await source.getSeries(malId);
      if (series === null) {
        result.notFound.push(malId);
        if (++consecutiveUnknown >= MAX_CONSECUTIVE_FAILURES) {
          result.aborted = `${MAX_CONSECUTIVE_FAILURES} unknown series in a row`;
          break;
        }
      } else {
        consecutiveUnknown = 0;
        const saved = await store.save(malId, series);
        result.updated++;
        if (saved.genresAdded > 0) result.gotGenres++;
        result.linksRemoved += saved.linksRemoved;
        if (saved.adult) result.adult.push(`${malId}: ${series.title}`);
        if (saved.statusChange) {
          result.statusChanges.push(`${series.title}: ${saved.statusChange.from} → ${saved.statusChange.to}`);
        }
      }
      consecutiveFailures = 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failures.push({ malId, message });
      console.error(`  ❌ ${malId}: ${message}`);
      if (error instanceof SourceError && error.fatal) {
        result.aborted = message;
        break;
      }
      if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        result.aborted = `${MAX_CONSECUTIVE_FAILURES} failures in a row`;
        break;
      }
    }
  }

  // Après coup : si la source répond 404 à tout, aucune série ne doit passer pour vérifiée.
  if (result.aborted === null) {
    for (const malId of result.notFound) {
      try {
        await store.markChecked(malId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push({ malId, message });
        console.error(`  ❌ ${malId}: ${message}`);
      }
    }
  }

  result.totalMs = Date.now() - startedAt;
  return result;
}

/**
 * Le job échoue sur une panne franche ou trop d'échecs. En dessous, le bilan suffit : une
 * seule fiche fautive ne doit pas envoyer une alerte toutes les 30 min.
 */
export function isFailedRun(result: MetadataRunResult): boolean {
  const { length } = result.failures;
  return (
    result.aborted !== null ||
    (length >= ALERT_MIN_FAILURES && length >= result.processed * ALERT_FAILURE_RATE)
  );
}

export function buildMetadataSummary(result: MetadataRunResult): string[] {
  const section = (title: string, items: string[]) =>
    items.length === 0
      ? []
      : [
          "",
          `**${title}**`,
          "",
          ...items.slice(0, MAX_LISTED).map((item) => `- ${item}`),
          ...(items.length > MAX_LISTED ? [`- … and ${items.length - MAX_LISTED} more`] : []),
        ];

  return [
    "### Series metadata",
    "",
    "| | |",
    "|---|---|",
    `| Series in this batch | ${result.due} |`,
    `| Processed | ${result.processed} |`,
    `| Updated | ${result.updated} |`,
    `| Got new genres | ${result.gotGenres} |`,
    `| Outdated genre or theme links removed | ${result.linksRemoved} |`,
    `| Unknown to the source | ${result.notFound.length} |`,
    `| Failed, retried next run | ${result.failures.length} |`,
    `| Duration | ${fmtMs(result.totalMs)} |`,
    ...(result.aborted ? ["", `⚠️ Stopped early: ${result.aborted}.`] : []),
    ...section("Status changes", result.statusChanges),
    ...section("Now rated adult, genre not added", result.adult),
    ...section("Unknown to the source", result.notFound.map(String)),
    ...section("Failures", result.failures.map(({ malId, message }) => `${malId}: ${message}`)),
  ];
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
