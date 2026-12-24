import { ScrapedChapter } from "../types";
import { scraperSignal } from "../lib/http";
import { declareFullListing } from "../lib/staleChapters";
import { sharesAuthor, titleKey, type SeriesIdentity } from "../lib/seriesIdentity";
import * as cheerio from "cheerio";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
  Connection: "keep-alive",
};

/** Durée de vie de la liste des séries : un run du cron la lit une fois, le site au plus une fois par heure. */
const CATALOGUE_TTL_MS = 60 * 60 * 1000;

/** Pages de la liste demandées de front. */
const CATALOGUE_CONCURRENCY = 3;

/** À partir de ce nombre de mots, un titre identique suffit à reconnaître la série. */
const DISTINCTIVE_TITLE_WORDS = 3;

/**
 * Pages dont Asura a rempli les autres titres avec ceux d'une AUTRE série (résumé et titre
 * relus le 2026-12-24). Pour elles, seul le titre affiché compte.
 */
const MIXED_UP_PAGES = new Set([
  "after-the-moonlight-falls-trial", // porte aussi ceux de la première adaptation
  "doctors-rebirth", // porte aussi ceux de « A True Doctor »
  "heavenly-demon-instructor", // porte ceux de « Heavenly Demon Reborn! »
  "sss-class-gacha-hunter", // porte ceux de « SSS-Class Revival Hunter »
  "the-time-of-the-terminally-ill-extra", // porte ceux de « Bad Deeds of the Terminally Ill Empress »
  "tomb-raider-kin-g", // « End Line », la suite : porte aussi ceux de « Tomb Raider King »
  "god-tier-extras-ultimate-guide-remake", // porte aussi ceux de la première version
]);

/** « 헬무트 » (Helmut) nomme deux séries : un titre d'origine plus court, d'un seul mot, ne suffit pas. */
const DISTINCTIVE_NATIVE_LETTERS = 4;

const HANGUL = /\p{Script=Hangul}/u;

/** « Necromancer Academy and the Genius Summoner » et « Necromancer Academy's Genius Summoner ». */
function withoutSmallWords(title: string): string {
  return titleKey(title.replace(/['’]s\b|\b(?:the|a|an|and)\b/gi, ""));
}

/** Une série de la liste d'Asura. */
export interface AsuraSeries {
  slug: string;
  title: string;
  url: string;
  titleKey: string;
  /** Tous ses titres, celui affiché compris, sous forme comparable. */
  keys: Set<string>;
  /** Asura donne-t-il son titre coréen ? */
  hasKoreanTitle: boolean;
  authors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Déballe la sérialisation des props d'un îlot Astro.
 *
 * Astro n'envoie pas les props en JSON brut : chaque valeur est encodée en
 * `[type, valeur]` (`[0, 199]` pour un nombre, `[1, [...]]` pour un tableau dont
 * les éléments sont eux-mêmes encodés), et `[0]` seul vaut `null`/`undefined`.
 * Sans ce déballage, `chapters` est un tableau de tuples et `is_premium` vaut
 * `[0, true]` — jamais `true`.
 *
 * Le discriminant `typeof value[0] === "number"` suffit à distinguer un tuple
 * d'un vrai tableau : dans un tableau encodé, les éléments sont des tuples
 * (donc des tableaux), jamais des nombres nus.
 */
function unwrapAstroProps(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (typeof value[0] === "number") {
      return value.length > 1 ? unwrapAstroProps(value[1]) : null;
    }
    return value.map(unwrapAstroProps);
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, unwrapAstroProps(entry)])
    );
  }

  return value;
}

export class AsuraComicScraper {
  private baseUrl = "https://asurascans.com";

  private catalogue: { series: Promise<AsuraSeries[]>; readAt: number } | null = null;

  /**
   * Main method to scrape chapters for a manga title
   *
   * 🔴 La série est cherchée dans la liste COMPLÈTE d'Asura, pas par sa recherche suivie
   * d'un score de ressemblance. L'ancien score jetait les mots de moins de trois lettres :
   * « Pick Me Up » devenait « pick », et sa page « Pick Me Up, Infinite Gacha » était
   * refusée. À l'inverse, il acceptait des séries différentes aux titres proches.
   */
  async scrapeChapters(
    mangaTitle: string,
    malId?: number,
    titleSynonyms?: string[],
    titleEnglish?: string,
    _knownLink?: string,
    identity?: SeriesIdentity
  ): Promise<ScrapedChapter[]> {
    try {
      const titles = [mangaTitle, titleEnglish, ...(titleSynonyms ?? [])].filter(
        (title): title is string => !!title
      );
      const match = this.findSeries(await this.getCatalogue(), titles, identity);
      if (!match) {
        console.log(`Asura: "${mangaTitle}"${malId ? ` (MAL ID: ${malId})` : ""} is not listed`);
        return [];
      }

      console.log(`Asura: "${mangaTitle}" → ${match.title} - ${match.url}`);
      return await this.getChapters(match.url);
    } catch (error) {
      console.error("Error scraping AsuraComic:", error);
      throw error;
    }
  }

  /** Liste complète des séries, partagée entre les appels. Un échec n'est pas retenu. */
  private getCatalogue(): Promise<AsuraSeries[]> {
    if (this.catalogue && Date.now() - this.catalogue.readAt < CATALOGUE_TTL_MS) {
      return this.catalogue.series;
    }
    const current = { series: this.readCatalogue(), readAt: Date.now() };
    this.catalogue = current;
    current.series.catch(() => {
      if (this.catalogue === current) this.catalogue = null;
    });
    return current.series;
  }

  private async readCatalogue(): Promise<AsuraSeries[]> {
    const first = await this.readCataloguePage(1);
    const bySlug = new Map(first.series.map((series) => [series.slug, series]));

    let next = 2;
    const worker = async () => {
      while (next <= first.totalPages) {
        for (const series of (await this.readCataloguePage(next++)).series) {
          bySlug.set(series.slug, series);
        }
      }
    };
    await Promise.all(Array.from({ length: CATALOGUE_CONCURRENCY }, worker));

    // La liste est triée par dernière mise à jour : une parution pendant la lecture peut
    // faire glisser une série d'une page à l'autre. Elle sera vue au run suivant.
    if (bySlug.size < first.totalCount) {
      console.warn(`⚠️ Asura: ${bySlug.size} series read out of ${first.totalCount}`);
    }
    console.log(`Asura: ${bySlug.size} series listed`);
    return [...bySlug.values()];
  }

  private async readCataloguePage(
    page: number
  ): Promise<{ series: AsuraSeries[]; totalPages: number; totalCount: number }> {
    const response = await fetch(`${this.baseUrl}/browse?page=${page}`, {
      signal: scraperSignal(),
      headers: HEADERS,
    });
    if (!response.ok) {
      throw new Error(`Series list failed with status: ${response.status}`);
    }

    const island = this.findIsland(
      cheerio.load(await response.text()),
      (props) => Array.isArray(props.initialSeries)
    );
    const totalPages = Number(island?.initialTotalPages);
    // Une page sans série lisible est un changement du site, pas une série absente.
    if (!island || !(island.initialSeries as unknown[]).length || !(totalPages >= 1)) {
      throw new Error(`Series list unreadable on page ${page}`);
    }
    return {
      series: (island.initialSeries as unknown[]).flatMap((entry) => this.toSeries(entry) ?? []),
      totalPages,
      totalCount: Number(island.totalCount) || 0,
    };
  }

  private toSeries(entry: unknown): AsuraSeries | null {
    if (!isRecord(entry)) return null;
    const { slug, title, public_url: path } = entry;
    if (typeof slug !== "string" || typeof title !== "string" || typeof path !== "string") return null;
    const strings = (value: unknown[]) =>
      value.filter((v): v is string => typeof v === "string" && /[\p{L}\p{N}]/u.test(v));
    // Certaines pages rangent tous leurs titres dans un seul, séparés par « • ».
    const titles = strings([title, ...(Array.isArray(entry.alt_titles) ? entry.alt_titles : [])])
      .flatMap((t) => t.split("•"));
    return {
      slug,
      title,
      url: new URL(path, this.baseUrl).href,
      titleKey: titleKey(title),
      keys: new Set(titles.map(titleKey)),
      hasKoreanTitle: titles.some((t) => HANGUL.test(t)),
      authors: strings([entry.author, entry.artist]).filter((name) => name !== "undefined"),
    };
  }

  /**
   * La série cherchée, ou `null` dans le doute : mieux vaut aucun chapitre que ceux d'une autre.
   *
   * ⚠️ Un auteur différent ne prouve rien ici : Asura transcrit les noms à sa façon (« Black
   * Ajin » pour « Heuk Ain ») et affiche souvent le studio. Un auteur commun, lui, confirme.
   */
  private findSeries(
    catalogue: AsuraSeries[],
    titles: string[],
    identity?: SeriesIdentity
  ): AsuraSeries | null {
    const wordCount = (title: string) => title.trim().split(/\s+/).length;
    const native = identity?.nativeTitle?.trim() || null;
    const nativeKey = native ? titleKey(native) : "";
    const distinctiveNative =
      wordCount(native ?? "") > 1 || nativeKey.length >= DISTINCTIVE_NATIVE_LETTERS;
    const known = new Set([...titles.map(titleKey), nativeKey].filter(Boolean));

    const loose = new Set(titles.map(withoutSmallWords).filter(Boolean));

    let best: { series: AsuraSeries; rank: number } | null = null;
    for (const series of catalogue) {
      const sameTitle = known.has(series.titleKey);
      const others = MIXED_UP_PAGES.has(series.slug) ? new Set<string>() : series.keys;
      const sameNative = nativeKey !== "" && others.has(nativeKey);
      const distinctiveTitle = wordCount(series.title) >= DISTINCTIVE_TITLE_WORDS;
      const almostSameTitle =
        distinctiveTitle && !series.hasKoreanTitle && loose.has(withoutSmallWords(series.title));
      if (!sameTitle && !almostSameTitle && ![...known].some((key) => others.has(key))) continue;

      const sameAuthor = sharesAuthor(identity?.authors ?? [], series.authors) === true;
      let rank = 0;
      if (sameTitle && (sameNative || sameAuthor || distinctiveTitle)) {
        rank = 3;
      } else if (sameAuthor || (sameNative && distinctiveNative)) {
        rank = 2;
      } else if (almostSameTitle || (sameTitle && !series.hasKoreanTitle)) {
        // Rien ne confirme : accepté si aucun titre coréen ne le contredit.
        rank = 1;
      }
      if (rank > (best?.rank ?? 0)) best = { series, rank };
    }
    return best?.series ?? null;
  }

  /**
   * Get chapters from a manga page
   */
  private async getChapters(mangaUrl: string): Promise<ScrapedChapter[]> {
    try {
      console.log(`Fetching chapters from: ${mangaUrl}`);

      const response = await fetch(mangaUrl, {
        signal: scraperSignal(),
        headers: HEADERS,
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch manga page: ${response.status}`);
      }

      const html = await response.text();
      return this.parseChapters(html, mangaUrl);
    } catch (error) {
      console.error("Error fetching chapters:", error);
      throw error;
    }
  }

  /** Props du premier îlot Astro qui convient, ou `null`. */
  private findIsland(
    $: ReturnType<typeof cheerio.load>,
    accept: (props: Record<string, unknown>) => boolean
  ): Record<string, unknown> | null {
    for (const element of $("astro-island[props]").toArray()) {
      try {
        // Cheerio décode déjà les entités de l'attribut (`&quot;` → `"`).
        const props = unwrapAstroProps(JSON.parse($(element).attr("props") || ""));
        if (isRecord(props) && accept(props)) return props;
      } catch {
        continue;
      }
    }
    return null;
  }

  /** Props de l'îlot Astro qui alimente la liste des chapitres, ou `null` s'il est illisible. */
  private chapterIsland(
    $: ReturnType<typeof cheerio.load>
  ): { chapters: unknown[]; totalChapters?: unknown } | null {
    const props = this.findIsland($, ({ chapters }) => Array.isArray(chapters));
    return props && { chapters: props.chapters as unknown[], totalChapters: props.totalChapters };
  }

  /**
   * Tous les numéros de la série, verrouillés compris, si la page PROUVE les donner tous :
   * autant de chapitres dans l'îlot que son `totalChapters`. Sinon `null`.
   * (Relevé du 2026-12-24 : égalité sur les 162 pages de série existantes.)
   */
  private fullChapterNumbers(
    island: { chapters: unknown[]; totalChapters?: unknown } | null
  ): number[] | null {
    if (!island || island.chapters.length === 0) return null;
    if (island.totalChapters !== island.chapters.length) return null;
    const numbers = island.chapters.map((entry) =>
      isRecord(entry) ? parseFloat(String(entry.number)) : NaN
    );
    return numbers.every(Number.isFinite) ? numbers : null;
  }

  /** `…/comics/reality-quest-6e0e08db/…` → `reality-quest` : le suffixe change, pas la série. */
  private seriesSlug(url: string): string | null {
    return url.match(/\/comics\/([^/?#]+?)(?:-[0-9a-f]{8})?(?:[/?#]|$)/)?.[1] ?? null;
  }

  /**
   * Numéros des chapitres verrouillés (accès anticipé payant) sur une page série.
   *
   * ⚠️ Le DOM ne le dit PAS : le HTML servi par Asura rend le chapitre verrouillé
   * exactement comme les autres — même `<a>`, même libellé, aucun cadenas. Le
   * badge est ajouté après hydratation par React. Le seul signal disponible côté
   * serveur est le JSON des props de l'îlot Astro qui alimente la liste
   * (`<astro-island props="…">`), où chaque chapitre porte `is_premium` et
   * `early_access_until`. C'est pour ça qu'on parse du JSON ici plutôt qu'un
   * sélecteur : il n'existe pas de sélecteur qui distingue les deux.
   *
   * Les deux champs sont redondants en pratique (Asura passe `is_premium` à
   * `false` quand la fenêtre expire, ~6 h après publication), mais on teste les
   * deux : c'est la lecture prudente, et elle survit si l'un des deux disparaît.
   *
   * @returns l'ensemble des numéros verrouillés, ou `null` si l'îlot est
   *   introuvable/illisible — un `null` veut dire « on ne sait pas », pas
   *   « aucun verrou », et l'appelant doit le signaler.
   */
  private lockedChapterNumbers(island: { chapters: unknown[] } | null): Set<number> | null {
    if (!island) return null;
    const locked = new Set<number>();
    const now = Date.now();

    for (const entry of island.chapters) {
      if (!isRecord(entry)) continue;

      const number =
        typeof entry.number === "number"
          ? entry.number
          : typeof entry.number === "string"
            ? parseFloat(entry.number)
            : NaN;
      if (!Number.isFinite(number)) continue;

      const until =
        typeof entry.early_access_until === "string"
          ? Date.parse(entry.early_access_until)
          : NaN;

      if (entry.is_premium === true || (Number.isFinite(until) && until > now)) {
        locked.add(number);
      }
    }

    return locked;
  }

  /**
   * Parse chapters from manga page HTML
   */
  private parseChapters(html: string, mangaUrl: string): ScrapedChapter[] {
    const $ = cheerio.load(html);
    const chapters: ScrapedChapter[] = [];

    // ⚠️ Volontairement AVANT la boucle : un chapitre en accès anticipé est bien
    // listé sur la page, mais il n'est lisible que par les abonnés. Le remonter
    // ferait annoncer aux utilisateurs un chapitre qu'ils ne peuvent pas ouvrir,
    // et — plus gênant — il resterait ensuite en base comme « déjà vu », donc sa
    // sortie publique quelques heures plus tard ne déclencherait plus rien.
    const island = this.chapterIsland($);
    const locked = this.lockedChapterNumbers(island);
    if (locked === null) {
      // Ni exception ni filtrage : la page reste exploitable, mais on ne sait
      // plus reconnaître les verrous. À traiter comme un changement de markup.
      console.warn(
        `⚠️ Asura: no readable chapter island on ${mangaUrl} — premium chapters can no longer be filtered out`
      );
    } else if (locked.size > 0) {
      console.log(
        `Asura: skipping ${locked.size} premium/early-access chapter(s): ${[...locked].join(", ")}`
      );
    }

    try {
      // Chercher les liens de chapitres dans la structure AsuraScans
      $('.divide-y a[href*="/chapter/"]').each((_, element) => {
        const $el = $(element);
        const href = $el.attr("href");

        if (!href) return;

        // Construire l'URL complète selon le format AsuraScans
        let fullUrl: string;
        if (href.startsWith("http")) {
          fullUrl = href;
        } else if (href.startsWith("/")) {
          fullUrl = `${this.baseUrl}${href}`;
        } else {
          // Chemin relatif (ex: "chapter/90")
          fullUrl = `${mangaUrl}/${href}`;
        }

        // Extraire le numéro de chapitre depuis l'URL
        const chapterMatch = href.match(/\/chapter\/(\d+(?:\.\d+)?)/);

        if (!chapterMatch) return;

        const chapterNumber = parseFloat(chapterMatch[1]);
        if (isNaN(chapterNumber)) return;

        if (locked?.has(chapterNumber)) return;

        // Chercher la date de release avec le sélecteur spécifique
        let releaseDate: string | null = null;
        const dateText = $el
          .find(".text-sm.text-white\\/40")
          .text()
          .trim();

        if (dateText) {
          releaseDate = this.parseToTimestampTz(dateText);
        }

        chapters.push({
          chapter_number: chapterNumber,
          link: fullUrl,
          release_date: releaseDate,
        });
      });

      // Remove duplicates and sort
      const uniqueChapters = chapters.filter(
        (chapter, index, self) =>
          index ===
          self.findIndex((c) => c.chapter_number === chapter.chapter_number)
      );

      uniqueChapters.sort((a, b) => b.chapter_number - a.chapter_number);

      const numbers = this.fullChapterNumbers(island);
      const series = this.seriesSlug(mangaUrl);
      if (numbers && series) {
        declareFullListing(uniqueChapters, {
          numbers,
          owns: (link) => this.seriesSlug(link) === series,
        });
      }

      console.log(`Found ${uniqueChapters.length} chapters`);
      return uniqueChapters;
    } catch (error) {
      console.error("Error parsing chapters:", error);
      throw error;
    }
  }

  /**
   * Convertit une date textuelle anglaise (ex: "September 4th 2024")
   * en format timestamptz ISO compatible Supabase
   */
  private parseToTimestampTz(dateString: string): string | null {
    // Supprimer les suffixes anglais comme "st", "nd", "rd", "th"
    const cleanDate = dateString.replace(/(\d+)(st|nd|rd|th)/, "$1");

    // Créer un objet Date
    const date = new Date(cleanDate);

    if (isNaN(date.getTime())) {
      console.warn("Invalid date format:", dateString);
      return null;
    }

    // Retourner la date au format ISO avec fuseau horaire (timestamptz)
    return date.toISOString(); // ex: "2024-09-04T00:00:00.000Z"
  }

  /**
   * Parse date string to ISO format
   */
  private parseDate(dateStr: string): string | null {
    try {
      if (!dateStr || dateStr.trim() === "") return null;

      const trimmed = dateStr.trim().toLowerCase();

      // Handle relative dates
      if (trimmed.includes("ago")) {
        return this.parseRelativeDate(trimmed);
      }

      // Handle "today", "yesterday"
      if (trimmed === "today") {
        return new Date().toISOString();
      }

      if (trimmed === "yesterday") {
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        return yesterday.toISOString();
      }

      // Try to parse as regular date
      const date = new Date(dateStr);
      return isNaN(date.getTime()) ? null : date.toISOString();
    } catch (error) {
      console.error("Error parsing date:", dateStr, error);
      return null;
    }
  }

  /**
   * Parse relative date strings like "2 days ago"
   */
  private parseRelativeDate(dateStr: string): string | null {
    const now = new Date();

    const dayMatch = dateStr.match(/(\d+)\s*days?\s*ago/);
    if (dayMatch) {
      const days = parseInt(dayMatch[1]);
      now.setDate(now.getDate() - days);
      return now.toISOString();
    }

    const weekMatch = dateStr.match(/(\d+)\s*weeks?\s*ago/);
    if (weekMatch) {
      const weeks = parseInt(weekMatch[1]);
      now.setDate(now.getDate() - weeks * 7);
      return now.toISOString();
    }

    const monthMatch = dateStr.match(/(\d+)\s*months?\s*ago/);
    if (monthMatch) {
      const months = parseInt(monthMatch[1]);
      now.setMonth(now.getMonth() - months);
      return now.toISOString();
    }

    const hourMatch = dateStr.match(/(\d+)\s*hours?\s*ago/);
    if (hourMatch) {
      const hours = parseInt(hourMatch[1]);
      now.setHours(now.getHours() - hours);
      return now.toISOString();
    }

    return null;
  }
}

export const asuraComicScraper = new AsuraComicScraper();
