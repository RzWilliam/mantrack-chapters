import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Suivi prolongé des séries terminées ou arrêtées.
 *
 * Une série sort du suivi dès que MyAnimeList la dit terminée, alors que nos sources
 * publient souvent ses derniers chapitres plus tard. Elle reste donc relevée, au palier le
 * plus lent, tant qu'il nous manque des chapitres.
 *
 * 🔴 La limite de durée est ce qui garantit une sortie : une source qui numérote autrement
 * n'atteindra jamais le total de MyAnimeList. Elle écarte aussi les séries finies depuis
 * longtemps, dont un vieux chapitre rattrapé partirait en notification.
 */
export const ENDED_FOLLOW_DAYS = 180;

const DAY_MS = 24 * 60 * 60 * 1000;
const IDS_PER_READ = 500;

/** Séries terminées depuis peu, à relever, dont le dernier chapitre nous manque encore. */
export async function listEndedBehind<T extends { mal_id: number }>(
  db: SupabaseClient,
  malIds: number[],
  columns: string,
  intervalHours: number,
  now = Date.now()
): Promise<T[]> {
  const endedAfter = new Date(now - ENDED_FOLLOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const updatedBefore = new Date(now - intervalHours * 60 * 60 * 1000).toISOString();

  const behind: T[] = [];
  for (let i = 0; i < malIds.length; i += IDS_PER_READ) {
    const { data, error } = await db
      .from("mangas")
      .select(`${columns}, chapters`)
      .in("mal_id", malIds.slice(i, i + IDS_PER_READ))
      .in("status", ["Finished", "Discontinued"])
      .gte("published_to", endedAfter)
      .gt("chapters", 0)
      .or(`last_chapters_update.is.null,last_chapters_update.lt.${updatedBefore}`);
    if (error) throw new Error(`listing the ended series: ${error.message}`);

    for (const row of data as unknown as (T & { chapters: number })[]) {
      const { data: last, error: lastError } = await db
        .from("chapters")
        .select("id")
        .eq("manga_id", row.mal_id)
        .gte("chapter_number", row.chapters)
        .limit(1);
      if (lastError) throw new Error(`reading the last chapter: ${lastError.message}`);
      if (last.length === 0) behind.push(row);
    }
  }
  return behind;
}
