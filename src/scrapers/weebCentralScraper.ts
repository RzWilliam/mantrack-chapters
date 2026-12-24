import { ScrapedChapter } from "../types";
import { SCRAPER_TIMEOUT_MS } from "../lib/http";
import { isSameTitle, sharesAuthor, type SeriesIdentity } from "../lib/seriesIdentity";
import { MangaScraper } from "./types";
import { load } from "cheerio";

const BASE_URL = "https://weebcentral.com";

/** Recherches au plus pour une série : le titre habituel, puis ses autres titres. */
const MAX_SEARCHES = 4;

/** À partir de ce nombre de mots, un titre identique suffit à reconnaître la série. */
const DISTINCTIVE_TITLE_WORDS = 3;

interface SearchResult {
  id: string;
  title: string;
  authors: string[];
  /** Année de début, `null` si le site ne la donne pas. */
  year: number | null;
}

interface MangaChapter {
  id: string;
  title?: string;
  chapterNumber?: string | number;
  releaseDate?: string;
  [key: string]: unknown;
}

/** Saison portée par un libellé (« S2 - Episode 5 » → 2). Sans mention : la première. */
function seasonOf(title: string): number {
  return Number(title.match(/^S(\d+)\b/i)?.[1] ?? 1);
}

/**
 * Écarte les saisons qui RECOMMENCENT la numérotation, et toutes les suivantes.
 *
 * 🔴 Leurs numéros ne sont pas ceux de la série : après une saison 1 de 80 chapitres,
 * « S2 - Chapter 81 » est environ le 161e. L'enregistrer comme chapitre 81 ouvrirait
 * le mauvais chapitre au lecteur ; mieux vaut un lien absent qu'un lien faux. Une
 * saison qui CONTINUE la numérotation ne recoupe rien : elle est gardée.
 */
export function dropRestartedSeasons<
  T extends { title: string; chapter_number: number },
>(chapters: T[]): T[] {
  const seasons = [...new Set(chapters.map((c) => seasonOf(c.title)))].sort(
    (a, b) => a - b,
  );
  const kept = new Set<number>();
  const numbers = new Set<number>();

  for (const season of seasons) {
    const own = chapters.filter((c) => seasonOf(c.title) === season);
    if (own.some((c) => numbers.has(c.chapter_number))) break;
    own.forEach((c) => numbers.add(c.chapter_number));
    kept.add(season);
  }

  return chapters.filter((c) => kept.has(seasonOf(c.title)));
}

/**
 * Quand un numéro existe sous plusieurs libellés, ne garde que le libellé principal
 * (le plus fréquent de la série).
 *
 * ⚠️ Même risque de lien faux que les saisons : chez Berserk, « Prologue 1 » à
 * « Prologue 16 » précèdent « Chapter 1 » et portent ailleurs les numéros 0.01 à 0.16.
 */
export function preferMainLabel<
  T extends { title: string; chapter_number: number },
>(chapters: T[]): T[] {
  const labelOf = (c: T) => c.title.replace(/\s*\d+(\.\d+)?\s*$/, "");
  const counts = new Map<string, number>();
  for (const c of chapters) {
    counts.set(labelOf(c), (counts.get(labelOf(c)) ?? 0) + 1);
  }
  const main = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const mainNumbers = new Set(
    chapters.filter((c) => labelOf(c) === main).map((c) => c.chapter_number),
  );

  return chapters.filter(
    (c) => labelOf(c) === main || !mainNumbers.has(c.chapter_number),
  );
}

/**
 * Scraper pour Weeb Central utilisant got-scraping
 *
 * got-scraping reproduit le fingerprint TLS/HTTP2 d'un vrai navigateur,
 * ce qui contourne le blocage Cloudflare des IPs GitHub Actions sans
 * avoir à lancer un browser headless complet.
 */
export class WeebCentralScraper implements MangaScraper {
  /**
   * got-scraping est ESM-only, on l'importe dynamiquement pour compatibilité
   * avec le contexte CommonJS/tsx du projet.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async got(): Promise<any> {
    const { gotScraping } = await import("got-scraping");
    return gotScraping;
  }

  /**
   * Main method to scrape chapters for a manga title
   */
  async scrapeChapters(
    mangaTitle: string,
    malId?: number,
    titleSynonyms?: string[],
    titleEnglish?: string,
    _knownLink?: string,
    identity?: SeriesIdentity,
  ): Promise<ScrapedChapter[]> {
    try {
      console.log(
        `[Weeb Central] Searching for: ${mangaTitle}${malId ? ` (MAL ID: ${malId})` : ""}`,
      );

      const gotScraping = await this.got();
      const searchTitle = titleEnglish || mangaTitle;

      const titles = [searchTitle, mangaTitle, ...(titleSynonyms ?? [])];
      const authors = identity?.authors ?? [];

      // Steps 1 and 2: search, and stop at the first query that gives the series
      let bestMatch: SearchResult | null = null;
      for (const [index, query] of this.searchQueries(titles).entries()) {
        const results = await this.search(gotScraping, query);
        console.log(`[Weeb Central] "${query}": ${results.length} results`);
        bestMatch =
          this.findConfirmed(titles, results, authors) ??
          (index === 0 ? this.findSimilar(titles, results, authors, identity?.startYear) : null);
        if (bestMatch) break;
      }

      if (!bestMatch) {
        console.log(`[Weeb Central] No suitable match found`);
        return [];
      }

      console.log(
        `[Weeb Central] Best match: "${bestMatch.title}" (ID: ${bestMatch.id})`,
      );

      // Step 3: Fetch chapter list
      const cleanId = bestMatch.id.split("/")[0];
      const seriesUrl = `${BASE_URL}/series/${bestMatch.id}`;

      const chaptersResponse = await gotScraping.get(
        `${BASE_URL}/series/${cleanId}/full-chapter-list`,
        {
          headers: {
            "HX-Request": "true",
            "HX-Target": "chapter-list",
            "HX-Current-URL": seriesUrl,
            Referer: seriesUrl,
          },
          responseType: "text",
          // Borne la requête : got-scraping n'a pas de timeout par défaut, et sa
          // politique de retry (2 tentatives) multiplierait l'attente d'autant.
          timeout: { request: SCRAPER_TIMEOUT_MS },
          retry: { limit: 1 },
        },
      );

      const $chapters = load(chaptersResponse.body as string);
      const rawChapters: MangaChapter[] = [];

      $chapters('a[href*="/chapters/"]').each((_, el) => {
        const href = $chapters(el).attr("href") || "";
        const chapterId = href.split("/chapters/")[1];
        if (!chapterId) return;
        const title = $chapters(el).find("span.grow span").first().text().trim();
        const releaseDate = $chapters(el).find("time").attr("datetime") || "";
        rawChapters.push({ id: chapterId, title, releaseDate });
      });

      console.log(`[Weeb Central] Found ${rawChapters.length} chapters`);

      if (rawChapters.length === 0) return [];

      // Step 4: Map to ScrapedChapter
      const numbered = rawChapters
        .map((chapter) => {
          const chapterNumber = this.extractChapterNumber(
            chapter.title || "",
            chapter.chapterNumber || "",
            chapter.id,
          );
          if (chapterNumber === null) return null;
          return {
            title: chapter.title || "",
            chapter_number: chapterNumber,
            link: `${BASE_URL}/chapters/${chapter.id}`,
            release_date: chapter.releaseDate
              ? this.parseReleaseDate(chapter.releaseDate)
              : null,
          };
        })
        .filter((ch) => ch !== null);

      const kept = preferMainLabel(dropRestartedSeasons(numbered));
      if (kept.length < numbered.length) {
        console.log(
          `[Weeb Central] Ignored ${numbered.length - kept.length} chapters whose number belongs to another chapter`,
        );
      }

      const scrapedChapters: ScrapedChapter[] = kept.map(
        ({ chapter_number, link, release_date }) => ({
          chapter_number,
          link,
          release_date,
        }),
      );

      scrapedChapters.sort((a, b) => a.chapter_number - b.chapter_number);

      console.log(
        `[Weeb Central] Successfully scraped ${scrapedChapters.length} chapters`,
      );
      return scrapedChapters;
    } catch (error) {
      console.error("[Weeb Central] Error scraping chapters:", error);
      throw error;
    }
  }

  /**
   * Requêtes à essayer, dans l'ordre, sans doublon.
   *
   * 🔴 La recherche du site bute sur la ponctuation : « Rent-A-Girlfriend » ne rend rien,
   * « Rent A Girlfriend » trouve la série. Et une série peut y être rangée sous son titre
   * d'origine ou un autre nom. Avec une seule requête, 55 séries en cours sur 561 restaient
   * introuvables alors qu'elles y étaient (décembre 2026).
   */
  private searchQueries(titles: string[]): string[] {
    const spaced = (title: string) => title.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const [main, original = main, ...synonyms] = titles;
    const seen = new Set<string>();
    return [
      this.truncateAtSpecialChar(main),
      spaced(main),
      this.truncateAtSpecialChar(original),
      ...synonyms.map((title) => this.truncateAtSpecialChar(title)),
    ]
      .filter((query, index) => {
        const key = query.toLowerCase();
        if (seen.has(key) || (index > 0 && !/[a-z]{2}/.test(key))) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_SEARCHES);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async search(gotScraping: any, query: string): Promise<SearchResult[]> {
    const searchParams = new URLSearchParams({
      limit: "32",
      offset: "0",
      text: query,
      sort: "Best Match",
      order: "Descending",
      official: "Any",
      anime: "Any",
      adult: "Any",
      display_mode: "Full Display",
    });

    const response = await gotScraping.get(`${BASE_URL}/search/data?${searchParams}`, {
      headers: {
        "HX-Request": "true",
        "HX-Current-URL": `${BASE_URL}/search?text=${encodeURIComponent(query)}&sort=Best+Match&order=Descending&official=Any&anime=Any&adult=Any&display_mode=Full+Display`,
        Referer: `${BASE_URL}/`,
      },
      responseType: "text",
      // Borne la requête : got-scraping n'a pas de timeout par défaut, et sa
      // politique de retry (2 tentatives) multiplierait l'attente d'autant.
      timeout: { request: SCRAPER_TIMEOUT_MS },
      retry: { limit: 1 },
    });

    const $ = load(response.body as string);
    const results: SearchResult[] = [];
    $("article.bg-base-300").each((_, el) => {
      const href = $(el).find("section a").first().attr("href") || "";
      const id = href.split("/series/")[1] || "";
      const title =
        $(el).find("section.hidden.lg\\:block .tooltip a").text().trim() ||
        $(el).find("section a .text-ellipsis").text().trim();
      const authors = $(el)
        .find("section.hidden strong")
        .filter((_, label) => $(label).text().startsWith("Author"))
        .first()
        .parent()
        .find("span")
        .map((_, name) => $(name).text().replace(/,\s*$/, "").trim())
        .get()
        .filter(Boolean);
      const year = $(el)
        .find("section.hidden strong")
        .filter((_, label) => $(label).text().startsWith("Year"))
        .first()
        .parent()
        .find("span")
        .text();
      if (id && title) results.push({ id, title, authors, year: parseInt(year, 10) || null });
    });
    return results;
  }

  /**
   * La série dont on est sûr : un de ses titres, à l'identique, et un auteur en commun.
   * Sans auteur en commun, le titre ne suffit que s'il est assez long : les noms coréens
   * sont transcrits de mille façons, mais « Wind Breaker » désigne deux séries.
   */
  private findConfirmed(
    titles: string[],
    results: SearchResult[],
    authors: string[],
  ): SearchResult | null {
    const wordCount = (title: string) => title.replace(/\([^)]*\)/g, "").trim().split(/\s+/).length;
    const written = new Set(titles.map((title) => title.trim().toLowerCase()));
    const sure = results.filter(
      (r) =>
        // « (Volume) » : la même série, mais parfois numérotée par tome.
        !/\(volume\)$/i.test(r.title) &&
        titles.some((title) => isSameTitle(title, r.title)) &&
        (sharesAuthor(authors, r.authors) || wordCount(r.title) >= DISTINCTIVE_TITLE_WORDS),
    );
    // « Citrus » et « Citrus+ » ne diffèrent que d'un signe : le titre écrit pareil d'abord.
    return sure.find((r) => written.has(r.title.toLowerCase())) ?? sure[0] ?? null;
  }

  /**
   * À défaut, le titre le plus ressemblant, sauf s'il est différent ET d'un autre auteur :
   * « Wake Up, Girls! » recevait les chapitres de « Wake Up Deadman ».
   *
   * 🔴 Un titre identique d'un autre auteur n'est gardé que si l'année de début concorde :
   * « Rainbow » (Kim Jae-Hwan, 1993) recevait celui d'Abe George (2002). L'année reconnaît
   * les noms écrits autrement : « Doom Breaker » (Cheongdam ou Blue-Deep), 2021 des deux côtés.
   */
  private findSimilar(
    titles: string[],
    results: SearchResult[],
    authors: string[],
    startYear?: number | null,
  ): SearchResult | null {
    const sameStart = (year: number | null) =>
      !!startYear && year !== null && Math.abs(year - startYear) <= 1;
    const [main, ...others] = titles;
    const possible = results.filter(
      (r) =>
        sharesAuthor(authors, r.authors) !== false ||
        (sameStart(r.year) && titles.some((title) => isSameTitle(title, r.title))),
    );
    return this.findBestMatch(main, possible, others);
  }

  /**
   * Truncate a title at the first special character for use as search query.
   * Keeps the truncated form only if it's long enough to be meaningful.
   *
   *   "The Swordmaster's Son" → "The Swordmaster"
   *   "Re:Zero"               → "Re:Zero"  (too short before ':')
   *   "Solo Leveling"         → "Solo Leveling"
   */
  private truncateAtSpecialChar(title: string): string {
    const match = title.match(/^([\w\s]+)/);
    const truncated = match ? match[1].trim() : title;
    return truncated.length >= 5 ? truncated : title;
  }

  /**
   * Find best match using title similarity
   *
   * 🔴 Un titre d'un seul mot ne passe pas par la similarité : elle accepte tout titre qui
   * le contient, et « X » (CLAMP) recevait les 420 chapitres de Hunter x Hunter, « Bless »
   * ceux de KonoSuba. Il faut le titre exact, ou ce titre suivi d'un sous-titre. À défaut,
   * les autres titres connus de la série sont essayés (« Reborn! » → « Katekyo Hitman
   * Reborn! »).
   */
  private findBestMatch<T extends { id: string; title: string }>(
    searchQuery: string,
    results: T[],
    otherTitles: string[] = [],
  ): T | null {
    const normalizedQuery = this.normalizeTitle(searchQuery);
    const queryWords = normalizedQuery.split(/\s+/).filter((w) => w.length > 0);

    if (queryWords.length <= 1) {
      const match =
        queryWords.length === 1 &&
        (results.find((r) => this.normalizeTitle(r.title) === normalizedQuery) ??
          results.find((r) => this.normalizeTitle(this.mainTitle(r.title)) === normalizedQuery));
      if (match) return match;
      const [next, ...rest] = otherTitles;
      return next === undefined ? null : this.findBestMatch(next, results, rest);
    }

    let bestMatch: T | null = null;
    let highestScore = 0;

    for (const result of results) {
      const score = this.calculateSimilarity(
        normalizedQuery,
        this.normalizeTitle(result.title),
        queryWords,
      );
      if (score > highestScore) {
        highestScore = score;
        bestMatch = result;
      }
    }

    return highestScore >= 0.6 ? bestMatch : null;
  }

  /** « Genshiken - The Society… », « Sunny (MATSUMOTO Taiyou) » → ce qui précède. */
  private mainTitle(title: string): string {
    return title.split(/\s+[-–—(]|[:,]\s/)[0];
  }

  private extractChapterNumber(
    title: string,
    chapterNumber: string | number,
    chapterId: string,
  ): number | null {
    if (typeof chapterNumber === "number") return chapterNumber;

    if (typeof chapterNumber === "string" && chapterNumber.trim() !== "") {
      const num = parseFloat(chapterNumber);
      if (!isNaN(num)) return num;
    }

    const patterns = [
      /chapter[:\s-]*(\d+(?:\.\d+)?)/i,
      /ch[:\s.-]*(\d+(?:\.\d+)?)/i,
      /episode[:\s-]*(\d+(?:\.\d+)?)/i,
      /ep[:\s.-]*(\d+(?:\.\d+)?)/i,
      /#(\d+(?:\.\d+)?)/,
      /\b(\d+(?:\.\d+)?)\b/,
    ];

    for (const pattern of patterns) {
      const match = title.match(pattern);
      if (match?.[1]) {
        const num = parseFloat(match[1]);
        if (!isNaN(num)) return num;
      }
    }

    const idMatch = chapterId.match(/(\d+(?:\.\d+)?)/);
    if (idMatch?.[1]) {
      const num = parseFloat(idMatch[1]);
      if (!isNaN(num)) return num;
    }

    return null;
  }

  private parseReleaseDate(releaseDate: string | Date): string | null {
    try {
      if (releaseDate instanceof Date) return releaseDate.toISOString();
      if (typeof releaseDate === "string") {
        const parsed = new Date(releaseDate);
        if (!isNaN(parsed.getTime())) return parsed.toISOString();
      }
    } catch {
      // ignore
    }
    return null;
  }

  private calculateSimilarity(
    query: string,
    title: string,
    queryWords: string[],
  ): number {
    if (query === title) return 1.0;
    if (title.includes(query)) return 0.95;

    const titleWords = title.split(/\s+/);
    let matchedWords = 0;
    for (const w of queryWords) {
      if (titleWords.some((t) => t.includes(w))) matchedWords++;
    }

    const wordScore = matchedWords / queryWords.length;
    const distance = this.levenshteinDistance(query, title);
    const distanceScore = 1 - distance / Math.max(query.length, title.length);

    return wordScore * 0.7 + distanceScore * 0.3;
  }

  private levenshteinDistance(str1: string, str2: string): number {
    const matrix: number[][] = [];

    for (let i = 0; i <= str2.length; i++) matrix[i] = [i];
    for (let j = 0; j <= str1.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= str2.length; i++) {
      for (let j = 1; j <= str1.length; j++) {
        matrix[i][j] =
          str2[i - 1] === str1[j - 1]
            ? matrix[i - 1][j - 1]
            : Math.min(
                matrix[i - 1][j - 1] + 1,
                matrix[i][j - 1] + 1,
                matrix[i - 1][j] + 1,
              );
      }
    }

    return matrix[str2.length][str1.length];
  }

  private normalizeTitle(title: string): string {
    return title
      .toLowerCase()
      .trim()
      .replace(/[^\w\s]/g, "")
      .replace(/\s+/g, " ");
  }
}

export const weebCentralScraper = new WeebCentralScraper();
