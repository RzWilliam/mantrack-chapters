import type { Reference, SeriesMetadata } from "./source";

/**
 * Passage d'une fiche à la table `mangas`. Fonctions pures.
 *
 * 🔴 Règle unique : une valeur absente, vide ou nulle dans la fiche ne remplace JAMAIS une
 * valeur en base. Mieux vaut une information ancienne qu'une information perdue.
 */

/** Seuls types connus de l'application. Pour les autres (roman, one-shot…), type inchangé. */
const TYPES = new Set(["Manga", "Manhwa", "Manhua"]);

const day = (date: string | null | undefined) => date?.slice(0, 10);

/** Colonnes de `mangas` tenues à jour, vides comprises. */
function toRow(series: SeriesMetadata) {
  return {
    title: series.title,
    title_english: series.title_english,
    title_japanese: series.title_japanese,
    title_synonyms: series.title_synonyms,
    type: TYPES.has(series.type) ? series.type : null,
    chapters: series.chapters,
    volumes: series.volumes,
    status: series.status,
    publishing: series.status === "Publishing",
    published_from: day(series.published?.from),
    published_to: day(series.published?.to),
    score: series.score,
    scored_by: series.scored_by,
    rank: series.rank,
    popularity: series.popularity,
    members: series.members,
    favorites: series.favorites,
    synopsis: series.synopsis,
    background: series.background,
    image_url: series.images?.jpg?.image_url,
    large_image_url: series.images?.jpg?.large_image_url,
    small_image_url: series.images?.jpg?.small_image_url,
    authors: series.authors,
    serializations: series.serializations,
    explicit_genres: series.explicit_genres,
    demographics: series.demographics,
  };
}

export type MetadataRow = ReturnType<typeof toRow>;
export const METADATA_COLUMNS =
  "title, title_english, title_japanese, title_synonyms, type, chapters, volumes, status, publishing, " +
  "published_from, published_to, score, scored_by, rank, popularity, members, favorites, synopsis, background, " +
  "image_url, large_image_url, small_image_url, authors, serializations, explicit_genres, demographics";

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === 0 || value === "" ||
    (Array.isArray(value) && value.length === 0);
}

/** Les listes de références se comparent par identifiant, seul élément stable. */
function comparable(value: unknown): string {
  if (Array.isArray(value) && value.some((item) => item && typeof item === "object")) {
    return JSON.stringify(value.map((item) => (item as Reference).mal_id));
  }
  return JSON.stringify(value ?? null);
}

/** Seulement les colonnes renseignées par la fiche et différentes en base. */
export function metadataChanges(
  stored: Partial<Record<keyof MetadataRow, unknown>>,
  series: SeriesMetadata
): Partial<MetadataRow> {
  return Object.fromEntries(
    Object.entries(toRow(series)).filter(
      ([column, value]) =>
        !isEmpty(value) && comparable(value) !== comparable(stored[column as keyof MetadataRow])
    )
  ) as Partial<MetadataRow>;
}

/** Liens à ajouter et à retirer. Une fiche sans aucun nom ne retire rien. */
export function linkChanges(storedIds: number[], wantedIds: number[]): { add: number[]; remove: number[] } {
  const wanted = new Set(wantedIds);
  return {
    add: [...wanted].filter((id) => !storedIds.includes(id)),
    remove: wanted.size > 0 ? storedIds.filter((id) => !wanted.has(id)) : [],
  };
}
