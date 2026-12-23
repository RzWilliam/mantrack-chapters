import type { SupabaseClient } from "@supabase/supabase-js";
import { linkChanges, metadataChanges, METADATA_COLUMNS, type MetadataRow } from "./mapping";
import type { SeriesMetadata } from "./source";

/**
 * Lectures et écritures de la mise à jour des infos de séries.
 *
 * Tables écrites : `mangas`, `manga_genres`, `manga_themes`, et `genres` ou `themes`
 * quand MyAnimeList crée un nouveau nom. Rien d'autre.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Série avec chapitres et pas terminée : c'est là que statut et total bougent. */
export const ACTIVE_TTL_DAYS = 7;
export const DEFAULT_TTL_DAYS = 30;

/** Plafond de lignes d'une réponse PostgREST. */
const PAGE = 1000;
const IDS_PER_READ = 500;
/** Tranche de `mal_id` lue d'un coup dans la recherche des séries sans genre. */
const ID_WINDOW = 20_000;
const ENDED = new Set(["Finished", "Discontinued"]);

const TAXONOMY = {
  genres: { links: "manga_genres", column: "genre_id" },
  themes: { links: "manga_themes", column: "theme_id" },
} as const;
type TaxonomyTable = keyof typeof TAXONOMY;

/** L'application écarte ces séries à l'import et n'a pas ces genres dans ses filtres. */
const ADULT_GENRES = new Set(["Hentai", "Erotica"]);

export interface SavedSeries {
  statusChange: { from: string | null; to: string } | null;
  genresAdded: number;
  linksRemoved: number;
  /** Classée adulte par MyAnimeList depuis son import. À trancher à la main. */
  adult: boolean;
}

interface QueueRow {
  mal_id: number;
  status: string | null;
  last_metadata_update: string | null;
  manga_genres: { genre_id: number }[] | null;
}

/**
 * Périmée : jamais relevée, relevée avant la limite, ou datée du futur (une ligne en base
 * porte 2028 et ne serait plus jamais relue).
 */
function isStale(row: QueueRow, ttlDays: number, now: number): boolean {
  if (!row.last_metadata_update) return true;
  const at = Date.parse(row.last_metadata_update);
  return at < now - ttlDays * DAY_MS || at > now;
}

const cutoff = (now: number) => new Date(now - DEFAULT_TTL_DAYS * DAY_MS).toISOString();
const neverOrFuture = (now: number) =>
  `last_metadata_update.is.null,last_metadata_update.gt.${new Date(now).toISOString()}`;

const byAge = (a: QueueRow, b: QueueRow) =>
  (a.last_metadata_update ?? "").localeCompare(b.last_metadata_update ?? "") || a.mal_id - b.mal_id;

export class MetadataStore {
  private readonly ids: Partial<Record<TaxonomyTable, Map<string, number>>> = {};

  constructor(private readonly db: SupabaseClient) {}

  /**
   * Séries à relever, dans l'ordre : sans genre avec chapitres, sans genre, avec chapitres,
   * puis les plus anciennes. Une série relevée quitte la file jusqu'à sa prochaine échéance,
   * même si MyAnimeList ne lui donne aucun genre : sans cela, elle resterait en tête.
   */
  async listDue(limit: number, now = Date.now()): Promise<number[]> {
    const followed = (await this.readFollowed()).filter((row) =>
      isStale(row, ENDED.has(row.status ?? "") ? DEFAULT_TTL_DAYS : ACTIVE_TTL_DAYS, now)
    );
    const noGenre = (row: QueueRow) => (row.manga_genres ?? []).length === 0;
    const queue = [
      ...followed.filter(noGenre).sort(byAge),
      ...(await this.readStaleWithoutGenre(now)).sort(byAge),
      ...followed.filter((row) => !noGenre(row)).sort(byAge),
    ].map((row) => row.mal_id);

    const due = new Set(queue);
    if (due.size < limit) {
      // Le lot le plus ancien peut recouper ce qui est déjà en file : on lit `limit` lignes.
      for (const malId of await this.readOldest(limit, now)) due.add(malId);
    }
    return [...due].slice(0, limit);
  }

  /**
   * Enregistre une fiche. Lève à la première écriture refusée.
   *
   * 🔴 L'ordre compte : liens ajoutés, puis liens en trop retirés, puis la ligne et sa date.
   * Une coupure laisse au pire un lien de trop, jamais une série sans genre, et la date
   * n'avance qu'une fois tout écrit : la série est reprise au passage suivant.
   */
  async save(malId: number, series: SeriesMetadata): Promise<SavedSeries> {
    const { data, error } = await this.db
      .from("mangas")
      .select(`${METADATA_COLUMNS}, manga_genres(genre_id), manga_themes(theme_id)`)
      .eq("mal_id", malId)
      .single();
    if (error) throw new Error(`reading the series: ${error.message}`);
    const stored = data as unknown as Partial<Record<keyof MetadataRow, unknown>> & {
      manga_genres: { genre_id: number }[];
      manga_themes: { theme_id: number }[];
    };

    const genres = linkChanges(
      stored.manga_genres.map((link) => link.genre_id),
      await this.idsOf(
        "genres",
        series.genres.map((genre) => genre.name).filter((name) => !ADULT_GENRES.has(name))
      )
    );
    const themes = linkChanges(
      stored.manga_themes.map((link) => link.theme_id),
      await this.idsOf("themes", series.themes.map((theme) => theme.name))
    );
    await this.addLinks("genres", malId, genres.add);
    await this.addLinks("themes", malId, themes.add);
    await this.removeLinks("genres", malId, genres.remove);
    await this.removeLinks("themes", malId, themes.remove);

    const changes = metadataChanges(stored, series);
    await this.updateSeries(malId, changes);

    return {
      statusChange: changes.status
        ? { from: (stored.status as string | null) ?? null, to: changes.status }
        : null,
      genresAdded: genres.add.length,
      linksRemoved: genres.remove.length + themes.remove.length,
      adult: series.genres.some((genre) => ADULT_GENRES.has(genre.name)),
    };
  }

  /**
   * Série que la source ne connaît pas : ses infos restent, seule la date avance. Elle
   * sera revérifiée à la prochaine échéance au lieu de revenir à chaque passage.
   */
  async markChecked(malId: number): Promise<void> {
    await this.updateSeries(malId, {});
  }

  private async updateSeries(malId: number, changes: Record<string, unknown>): Promise<void> {
    const { data, error } = await this.db
      .from("mangas")
      .update({ ...changes, last_metadata_update: new Date().toISOString() })
      .eq("mal_id", malId)
      .select("mal_id");
    if (error) throw new Error(`updating the series: ${error.message}`);
    if (data?.length !== 1) throw new Error(`updating the series: ${data?.length ?? 0} rows written`);
  }

  /** Identifiants des genres ou thèmes, lus une fois par passage. Crée les noms nouveaux. */
  private async idsOf(table: TaxonomyTable, names: string[]): Promise<number[]> {
    const known = (this.ids[table] ??= await this.readIds(table));
    const missing = names.filter((name) => !known.has(name));
    if (missing.length > 0) {
      const { error } = await this.db
        .from(table)
        .upsert(missing.map((name) => ({ name })), { onConflict: "name", ignoreDuplicates: true });
      if (error) throw new Error(`adding to ${table}: ${error.message}`);
      for (const [name, id] of await this.readIds(table)) known.set(name, id);
    }
    return names.map((name) => {
      const id = known.get(name);
      if (id === undefined) throw new Error(`"${name}" is missing from ${table}`);
      return id;
    });
  }

  private async readIds(table: TaxonomyTable): Promise<Map<string, number>> {
    const { data, error } = await this.db.from(table).select("id, name");
    if (error) throw new Error(`reading ${table}: ${error.message}`);
    return new Map((data ?? []).map((row) => [row.name as string, row.id as number]));
  }

  private async addLinks(table: TaxonomyTable, malId: number, ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const { links, column } = TAXONOMY[table];
    const { error } = await this.db
      .from(links)
      .upsert(ids.map((id) => ({ manga_id: malId, [column]: id })), {
        onConflict: `manga_id,${column}`,
        ignoreDuplicates: true,
      });
    if (error) throw new Error(`adding to ${links}: ${error.message}`);
  }

  private async removeLinks(table: TaxonomyTable, malId: number, ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const { links, column } = TAXONOMY[table];
    const { error } = await this.db.from(links).delete().eq("manga_id", malId).in(column, ids);
    if (error) throw new Error(`removing from ${links}: ${error.message}`);
  }

  /** Séries ayant des chapitres. Même RPC paginée que le cron des chapitres. */
  private async readFollowed(): Promise<QueueRow[]> {
    const ids: number[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.db
        .rpc("get_chapters_manga_activity")
        .order("manga_id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`listing the series with chapters: ${error.message}`);
      const rows = (data ?? []) as { manga_id: number }[];
      // Les séries ajoutées à la main ont un identifiant négatif, inconnu de MyAnimeList.
      ids.push(...rows.map((row) => row.manga_id).filter((id) => id > 0));
      if (rows.length < PAGE) break;
    }

    const rows: QueueRow[] = [];
    for (let i = 0; i < ids.length; i += IDS_PER_READ) {
      const { data, error } = await this.db
        .from("mangas")
        .select("mal_id, status, last_metadata_update, manga_genres(genre_id)")
        .in("mal_id", ids.slice(i, i + IDS_PER_READ));
      if (error) throw new Error(`reading the series with chapters: ${error.message}`);
      rows.push(...(data as unknown as QueueRow[]));
    }
    return rows;
  }

  /**
   * Séries périmées sans aucun genre. Lues par tranches de `mal_id` : en une seule requête,
   * la recherche parcourt tout le catalogue et dépasse le délai de la base (mesuré).
   */
  private async readStaleWithoutGenre(now: number): Promise<QueueRow[]> {
    const { data: last, error: lastError } = await this.db
      .from("mangas")
      .select("mal_id")
      .order("mal_id", { ascending: false })
      .limit(1);
    if (lastError) throw new Error(`reading the last series: ${lastError.message}`);
    const maxId = (last?.[0]?.mal_id as number | undefined) ?? 0;

    const rows: QueueRow[] = [];
    for (let from = 0; from < maxId; from += ID_WINDOW) {
      for (let after = from; ; ) {
        const { data, error } = await this.db
          .from("mangas")
          .select("mal_id, status, last_metadata_update, manga_genres(genre_id)")
          .gt("mal_id", after)
          .lte("mal_id", from + ID_WINDOW)
          .is("manga_genres", null)
          .or(`last_metadata_update.lt.${cutoff(now)},${neverOrFuture(now)}`)
          .order("mal_id", { ascending: true })
          .limit(PAGE);
        if (error) throw new Error(`listing the series without genres: ${error.message}`);
        const page = data as unknown as QueueRow[];
        rows.push(...page);
        if (page.length < PAGE) break;
        after = page[page.length - 1].mal_id;
      }
    }
    return rows;
  }

  /** Les `limit` séries les plus anciennes, jamais relevées et dates futures en tête. */
  private async readOldest(limit: number, now: number): Promise<number[]> {
    const { data: undated, error: undatedError } = await this.db
      .from("mangas")
      .select("mal_id")
      .gt("mal_id", 0)
      .or(neverOrFuture(now))
      .order("mal_id", { ascending: true })
      .limit(PAGE);
    if (undatedError) throw new Error(`listing the undated series: ${undatedError.message}`);

    const ids = (undated ?? []).map((row) => row.mal_id as number);
    for (let from = 0; from < limit; from += PAGE) {
      const { data, error } = await this.db
        .from("mangas")
        .select("mal_id")
        .gt("mal_id", 0)
        .lt("last_metadata_update", cutoff(now))
        .order("last_metadata_update", { ascending: true })
        .order("mal_id", { ascending: true })
        .range(from, Math.min(from + PAGE, limit) - 1);
      if (error) throw new Error(`listing the oldest series: ${error.message}`);
      ids.push(...(data ?? []).map((row) => row.mal_id as number));
      if ((data?.length ?? 0) < PAGE) break;
    }
    return ids;
  }
}
