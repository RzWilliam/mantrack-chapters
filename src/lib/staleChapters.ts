import type { ScrapedChapter } from "../types";
import { storedNumber } from "./chapterDelta";

/**
 * Numéros en base que la source ne liste plus.
 *
 * 🔴 Raison d'être : le cron ajoute et met à jour, il ne retirait jamais rien. Quand une
 * source corrige sa numérotation, les anciens numéros restaient donc pour toujours
 * (Reality Quest, décembre 2026 : Asura revenu de 240 à 235, la base restée à 240).
 *
 * 🔴 L'absence d'un numéro ne prouve RIEN à elle seule : page partielle, série
 * partiellement retirée, regroupement de chapitres… Un numéro n'est retirable que sur
 * preuve, et il n'y en a que deux :
 *  1. le lien enregistré existe toujours, mais sous un AUTRE numéro (MangaDex, Weeb
 *     Central : l'adresse d'un chapitre ne dépend pas de son numéro) ;
 *  2. la source a déclaré sa liste complète (`declareFullListing`) et il n'y figure pas.
 * Tout le reste est au mieux signalé dans le bilan.
 */

/** Au-delà, rien n'est retiré pour cette série chez cette source : c'est à un humain de voir. */
export const MAX_STALE_PER_SERIES = 20;
export const MAX_STALE_SHARE = 0.1;

/**
 * Durée pendant laquelle la source doit avoir été relue SANS le numéro. Un chapitre
 * dépublié puis remis en ligne ne doit pas être retiré, sinon son retour préviendrait
 * les lecteurs une seconde fois.
 */
export const STALE_CONFIRM_MS = 48 * 60 * 60 * 1000;

interface FullListing {
  /** Tous les numéros listés, y compris ceux que le scraper écarte (accès payant). */
  numbers: number[];
  /** Le lien enregistré appartient-il bien à la série dont on a lu la page ? */
  owns: (link: string) => boolean;
}

const fullListings = new WeakMap<ScrapedChapter[], FullListing>();

/**
 * À n'appeler que si la source PROUVE que la liste est entière (un total annoncé et
 * vérifié, par exemple), jamais parce que la page « a l'air » complète.
 */
export function declareFullListing(chapters: ScrapedChapter[], listing: FullListing): void {
  fullListings.set(chapters, listing);
}

export interface StaleReview {
  /** Numéros dont on a la preuve qu'ils n'existent plus, sous le plafond. */
  stale: number[];
  /** Où la source range désormais les chapitres renumérotés, le plus haut. */
  movedTo: number | null;
  /** Numéros laissés en place, à regarder à la main. Vide dans le cas courant. */
  held: number[];
  reason?: "too many at once" | "no proof";
}

export function reviewStaleChapters(
  scraped: ScrapedChapter[],
  existing: Map<number, string | null>
): StaleReview {
  const full = fullListings.get(scraped);
  const numberByLink = new Map(scraped.map((c) => [c.link, storedNumber(c.chapter_number)]));
  const listed = new Set([...numberByLink.values(), ...(full?.numbers ?? []).map(storedNumber)]);

  const stale: number[] = [];
  const unproven: number[] = [];
  let movedTo: number | null = null;
  for (const [number, link] of existing) {
    if (listed.has(number)) continue;
    const target = link === null ? undefined : numberByLink.get(link);
    if (target !== undefined) movedTo = Math.max(movedTo ?? target, target);
    if (target !== undefined || (link !== null && full?.owns(link))) stale.push(number);
    else unproven.push(number);
  }

  const limit = Math.min(
    MAX_STALE_PER_SERIES,
    Math.max(3, Math.floor(existing.size * MAX_STALE_SHARE))
  );
  if (stale.length > limit) {
    return { stale: [], movedTo: null, held: stale, reason: "too many at once" };
  }

  // Sous le dernier numéro listé, un absent est presque toujours un découpage revu : sans
  // conséquence pour le lecteur. Au-dessus, il fausse le dernier chapitre de la série.
  const highest = Math.max(...listed);
  const held = unproven.filter((number) => number > highest);
  return { stale, movedTo, held, ...(held.length > 0 && { reason: "no proof" as const }) };
}

/** Ce qui a été retiré, ou laissé, pour une série chez une source. */
export interface RetirementReport {
  mangaId: number;
  provider: string;
  retired: number[];
  held: number[];
  reason?: string;
  /** Repère de notification redescendu, le cas échéant. */
  marker?: { from: number; to: number };
  /** Chapitres retirés mais repère non corrigé : la série risque de ne plus notifier. */
  markerError?: string;
}
