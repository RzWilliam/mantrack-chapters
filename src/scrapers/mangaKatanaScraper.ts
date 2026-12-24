import { ScrapedChapter } from "../types";
import { scraperSignal } from "../lib/http";
import { isOtherSeries, isSameTitle, type PageIdentity, type SeriesIdentity } from "../lib/seriesIdentity";
import * as cheerio from "cheerio";

/**
 * Taille (en caractères) sous laquelle une réponse 200 sans résultat est tenue pour
 * BLANCHE, c'est-à-dire une réponse de rate-limit et non une réponse de fond.
 *
 * ⚠️ La distinction est le cœur de l'optimisation : une page « aucun résultat »
 * complète porte tout le gabarit du site (des dizaines de Ko) et constitue une
 * réponse DÉFINITIVE — la retenter après un délai ne changera rien. Une « blank
 * 200 », elle, a un corps quasi vide : c'est le seul cas où attendre a un sens.
 */
const BLANK_SEARCH_HTML_CHARS =
  Number(process.env.MANGAKATANA_BLANK_HTML_CHARS) || 5_000;

/**
 * Délai avant la recherche de repli, appliqué UNIQUEMENT après une réponse blanche.
 *
 * ⚠️ Il valait 5 s, et sur TOUT repli — y compris après une absence de résultat
 * parfaitement légitime, donc sur la majorité des séries. MangaKatana affichait de
 * ce fait une médiane de 5,4 s là où toutes les autres sources sont sous 750 ms,
 * pesant ~74 % du temps de scraping d'un run pour 11 % de résultats utiles. Pire :
 * ce sommeil se déroule À L'INTÉRIEUR du jeton de concurrence de la source
 * (cf. `scraperManager.scrapeWithAllProviders`), immobilisant un des 4 jetons à ne
 * rien faire — plafond de débit 4 / 5,4 s, soit ~240 s de plancher pour 177 séries.
 *
 * Le débit des recherches, lui, est borné par `SEARCH_INTERVAL_MS`.
 */
const BLANK_RETRY_DELAY_MS =
  Number(process.env.MANGAKATANA_RETRY_DELAY_MS) || 750;

/**
 * Écart minimal entre deux RECHERCHES, tous appels confondus.
 *
 * 🔴 MangaKatana limite le débit de sa recherche : au-delà d'environ une toutes les
 * 3 s par adresse, elle répond 200 avec un corps vide (mesuré le 2026-12-22 : vide à
 * 1,6 s d'écart, complète à 3,2 s). Le cron en lançait plusieurs par seconde : ~95 %
 * des séries revenaient vides, et passaient pour absentes.
 */
const SEARCH_INTERVAL_MS = intervalFromEnv("MANGAKATANA_SEARCH_INTERVAL_MS", 4_000);

/**
 * Écart minimal entre deux REQUÊTES, recherches et pages confondues.
 *
 * 🔴 Seconde limite, relevée dans les journaux du cron : environ 90 requêtes par
 * fenêtre de 120 s et par adresse. Au-delà, tout revient vide jusqu'à la fin de la
 * fenêtre, pages de série comprises. À 1,6 s, on en envoie 75.
 */
const REQUEST_INTERVAL_MS = intervalFromEnv("MANGAKATANA_REQUEST_INTERVAL_MS", 1_600);

/** Pages de résultats lues au plus pour une recherche, quand les premières sont d'une autre série. */
const MAX_CANDIDATES = 3;

/** Une chaîne vide compte comme « non renseigné », 0 désactive l'écart. */
function intervalFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const parsed = Number(raw);
  return raw && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export interface MangaKatanaSearchResult {
  title: string;
  url: string;
  verifiedMatch?: boolean; // Indicates this result was verified via alt_name check
  /**
   * HTML de la page du manga, déjà téléchargé pour vérifier le titre lors d'un match
   * direct. Permet d'en extraire les chapitres sans refaire le même GET.
   */
  html?: string;
}

/**
 * Issue d'une recherche : ce qu'on a trouvé, et si la réponse méritait d'être retentée.
 *
 * `blank` distingue « MangaKatana n'a pas répondu correctement » de « MangaKatana dit
 * qu'il ne connaît pas cette série ». Sans cette distinction, tout repli devait payer
 * le délai anti-rate-limit, y compris quand la réponse était définitive.
 */
interface MangaKatanaSearch {
  results: MangaKatanaSearchResult[];
  blank: boolean;
}

/** Ce qu'une recherche a donné : des chapitres, ou des pages écartées car d'une autre série. */
interface MangaKatanaPick {
  chapters: ScrapedChapter[] | null;
  rejected: boolean;
}

export class MangaKatanaScraper {
  private baseUrl = "https://mangakatana.com";
  /** Date à partir de laquelle la prochaine recherche peut partir. */
  private nextSearchAt = 0;
  /** Date à partir de laquelle la prochaine requête, quelle qu'elle soit, peut partir. */
  private nextRequestAt = 0;

  constructor(
    private readonly searchIntervalMs = SEARCH_INTERVAL_MS,
    private readonly requestIntervalMs = REQUEST_INTERVAL_MS
  ) {}

  /**
   * Helper method to add delay between requests
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Attend le prochain créneau. Le créneau est réservé AVANT d'attendre : des séries
   * traitées en parallèle se mettent en file au lieu de partir ensemble.
   */
  private async waitForSlot(kind: "search" | "page"): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextRequestAt, kind === "search" ? this.nextSearchAt : 0);
    this.nextRequestAt = slot + this.requestIntervalMs;
    if (kind === "search") this.nextSearchAt = slot + this.searchIntervalMs;
    if (slot > now) await this.sleep(slot - now);
  }

  /**
   * Page de la série déduite d'un lien de chapitre (`/manga/<série>/c12` → `/manga/<série>`).
   */
  private seriesUrlFrom(chapterLink?: string): string | null {
    const path = chapterLink?.match(/^https:\/\/mangakatana\.com(\/manga\/[^/?#]+)/)?.[1];
    return path ? `${this.baseUrl}${path}` : null;
  }

  /**
   * Main method to scrape chapters for a manga title
   * @param mangaTitle - Titre du manga
   * @param malId - MAL ID (non utilisé par MangaKatana, mais requis par l'interface)
   * @param titleSynonyms - Optional array of alternative titles
   * @param titleEnglish - Optional English title to try as fallback
   * @param knownLink - Lien d'un chapitre déjà en base : sa série est lue sans recherche
   * @param identity - Auteurs et titre d'origine, pour écarter une homonyme
   */
  async scrapeChapters(mangaTitle: string, malId?: number, titleSynonyms?: string[], titleEnglish?: string, knownLink?: string, identity?: SeriesIdentity): Promise<ScrapedChapter[]> {
    try {
      console.log(`Scraping MangaKatana for: ${mangaTitle}${malId ? ` (MAL ID: ${malId})` : ''}`);

      const allTitles = [mangaTitle];
      if (titleEnglish) allTitles.push(titleEnglish);
      if (titleSynonyms) allTitles.push(...titleSynonyms);

      const knownUrl = this.seriesUrlFrom(knownLink);
      let rejected = false;
      if (knownUrl) {
        // 🔴 Une page déjà suivie n'est pas forcément la bonne : son adresse vient d'un
        // chapitre en base, et une erreur passée se reconduirait à chaque passage.
        const html = await this.fetchPage(knownUrl, { missingIsEmpty: true });
        rejected = this.isWrongPage(html, knownUrl, allTitles, identity);
        const chapters = rejected ? [] : this.parseChapters(html);
        if (chapters.length > 0) return chapters;
        console.log(`Known page is not usable, searching again: ${knownUrl}`);
      }

      let search = await this.searchManga(mangaTitle, allTitles, identity);
      let pick = await this.pickSeries(search.results, allTitles, identity, knownUrl, rejected);

      // Repli sur un autre titre — titre anglais s'il en existe un distinct, sinon premier
      // synonyme : c'est lui qui trouve les séries indexées sous leur titre anglais. Le
      // délai n'est payé que sur une réponse blanche (cf. `BLANK_RETRY_DELAY_MS`).
      if (!pick.chapters && (search.results.length === 0 || pick.rejected)) {
        const fallbackTitle = [titleEnglish, titleSynonyms?.[0]].find(
          (title) => title && title !== mangaTitle
        );

        if (fallbackTitle) {
          console.log(`No usable result with main title, trying: ${fallbackTitle}`);
          if (search.blank) await this.sleep(BLANK_RETRY_DELAY_MS);
          search = await this.searchManga(fallbackTitle, allTitles, identity);
          pick = await this.pickSeries(search.results, allTitles, identity, knownUrl, pick.rejected);
        }
      }

      // Encore vide après le repli : on ne sait PAS si la série existe. Le taire la
      // ferait passer pour absente, ce qui a caché cette panne pendant des mois.
      if (search.blank) {
        throw new Error("Search returned a blank page (rate limited)");
      }

      if (!pick.chapters) {
        console.log(`No suitable match found for "${mangaTitle}" on MangaKatana`);
        return [];
      }
      return pick.chapters;
    } catch (error) {
      console.error("Error scraping MangaKatana:", error);
      throw error;
    }
  }

  /**
   * Lit la page du meilleur résultat, ou du suivant quand c'est celle d'une autre série.
   * Sans page écartée, le choix est celui de `findBestMatch`, et rien de plus n'est lu.
   *
   * 🔴 Après une page écartée, la ressemblance ne suffit plus : il faut un titre identique.
   * Sinon « Orange » passait d'une homonyme à une autre série du même auteur.
   *
   * @param wrongUrl - page déjà lue pour cette série, et déjà écartée ou vide
   * @param rejected - une page a déjà été écartée pour cette série
   */
  private async pickSeries(
    results: MangaKatanaSearchResult[],
    titles: string[],
    identity: SeriesIdentity | undefined,
    wrongUrl: string | null,
    rejected: boolean
  ): Promise<MangaKatanaPick> {
    let remaining = results;

    for (let read = 0; read < MAX_CANDIDATES; read++) {
      const best = remaining.find((r) => r.verifiedMatch) ?? this.findBestMatch(titles, remaining);
      if (!best) break;
      remaining = remaining.filter((r) => r !== best);

      if (best.url === wrongUrl) {
        rejected = true;
        continue;
      }
      // La page d'un match direct a DÉJÀ été téléchargée pour vérifier ses titres.
      const html = best.html || (await this.fetchPage(best.url));
      if (this.isWrongPage(html, best.url, titles, identity)) {
        rejected = true;
        continue;
      }
      if (rejected && !this.carriesTitle(html, [...titles, identity?.nativeTitle ?? ""])) continue;
      console.log(`Best match: ${best.title} - ${best.url}`);
      return { chapters: this.parseChapters(html), rejected };
    }
    return { chapters: null, rejected };
  }

  /** Titres et auteurs affichés par la page d'une série. */
  private parseIdentity(html: string): PageIdentity {
    const $ = cheerio.load(html);
    const title = $(".info .heading").first().text().trim() || $("h1").first().text().trim();
    return {
      titles: [title, ...$(".alt_name").text().split(/[;/]/)].map((t) => t.trim()).filter(Boolean),
      authors: $(".authors .author").map((_, el) => $(el).text().trim()).get(),
    };
  }

  private carriesTitle(html: string, titles: string[]): boolean {
    return this.parseIdentity(html).titles.some((shown) => titles.some((title) => isSameTitle(shown, title)));
  }

  private isWrongPage(html: string, url: string, titles: string[], identity?: SeriesIdentity): boolean {
    if (!isOtherSeries(this.parseIdentity(html), identity, titles)) return false;
    console.log(`Page of another series (author and original title both differ): ${url}`);
    return true;
  }

  /**
   * Search for manga on MangaKatana
   */
  private async searchManga(title: string, allTitleVariants: string[], identity?: SeriesIdentity): Promise<MangaKatanaSearch> {
    try {
      const searchQuery = title.trim();
      // Format: https://mangakatana.com/?search=Test&search_by=book_name
      const searchUrl = `${this.baseUrl}/?search=${encodeURIComponent(
        searchQuery
      )}&search_by=book_name`;

      await this.waitForSlot("search");
      console.log(`Searching MangaKatana: ${searchUrl}`);

      const response = await fetch(searchUrl, {
        signal: scraperSignal(),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5",
          Connection: "keep-alive",
        },
        redirect: 'manual', // Handle redirects manually to detect direct matches
      });

      // If redirected (status 301, 302, 303, 307, 308), it's a direct match
      if (response.status >= 300 && response.status < 400) {
        const redirectUrl = response.headers.get('location');
        if (redirectUrl) {
          console.log(`Direct match - redirected to: ${redirectUrl}`);
          
          // Build full URL if it's relative
          const fullRedirectUrl = redirectUrl.startsWith('http') 
            ? redirectUrl 
            : `${this.baseUrl}${redirectUrl.startsWith('/') ? '' : '/'}${redirectUrl}`;
          
          // Verify the match by checking alternative titles on the manga page
          const verification = await this.verifyMangaMatch(fullRedirectUrl, allTitleVariants, identity);

          if (verification.matched) {
            // Extract title from URL or use search query as fallback
            const urlMatch = fullRedirectUrl.match(/\/manga\/([^/]+)/);
            const titleFromUrl = urlMatch
              ? decodeURIComponent(urlMatch[1]).replace(/-/g, ' ').replace(/\.\d+$/, '').trim()
              : searchQuery;

            return {
              results: [{
                title: titleFromUrl,
                url: fullRedirectUrl,
                verifiedMatch: true, // Mark as verified to skip findBestMatch
                // Transmise à l'appelant pour lui éviter de re-télécharger cette page.
                html: verification.html ?? undefined,
              }],
              // Une redirection est une réponse de fond : rien à retenter.
              blank: false,
            };
          } else {
            console.log(`Redirect found but manga doesn't match search criteria`);
            return { results: [], blank: false };
          }
        }
      }

      if (!response.ok && response.status !== 301 && response.status !== 302 && response.status !== 303 && response.status !== 307 && response.status !== 308) {
        throw new Error(`Search failed with status: ${response.status}`);
      }

      const html = await response.text();
      const results = this.parseSearchResults(html);

      // Corps quasi vide ET aucun résultat ⇒ « blank 200 » : MangaKatana a répondu
      // sans rien servir. C'est le SEUL cas qui justifie d'attendre avant de retenter.
      // Une page complète sans résultat est une réponse définitive.
      const blank = results.length === 0 && html.length < BLANK_SEARCH_HTML_CHARS;
      if (blank) {
        console.warn(
          `[DEBUG] Blank search response for "${searchQuery}" (${html.length} chars < ${BLANK_SEARCH_HTML_CHARS})`
        );
      }

      return { results, blank };
    } catch (error) {
      console.error("Error searching MangaKatana:", error);
      throw error;
    }
  }

  /**
   * Parse search results HTML
   */
  private parseSearchResults(html: string): MangaKatanaSearchResult[] {
    const $ = cheerio.load(html);
    const results: MangaKatanaSearchResult[] = [];

    try {
      console.log(`[DEBUG] HTML length: ${html.length} chars`);
      
      // MangaKatana uses #book_list .item for search results
      const items = $('#book_list .item');
      
      console.log(`[DEBUG] Found ${items.length} items with selector: #book_list .item`);

      if (items.length === 0) {
        console.warn("[DEBUG] No items found with #book_list .item");
        return [];
      }

      const seenUrls = new Set<string>();

      items.each((index, element) => {
        const $el = $(element);
        
        // Title and URL are in .title a
        const $link = $el.find('.title a').first();
        
        const href = $link.attr("href");
        if (!href) return;

        // Construire l'URL complète
        const fullUrl = href.startsWith("http")
          ? href
          : `${this.baseUrl}${href.startsWith("/") ? "" : "/"}${href}`;

        // Éviter les doublons
        if (seenUrls.has(fullUrl)) return;
        seenUrls.add(fullUrl);

        // Extraire le titre
        const title = $link.text().trim();

        if (title && fullUrl) {
          results.push({ title, url: fullUrl });
          console.log(`[DEBUG] Found result: ${title} - ${fullUrl}`);
        }
      });

      console.log(`[DEBUG] Total results found: ${results.length}`);
      return results;
    } catch (error) {
      console.error("[ERROR] Failed to parse search results:", error);
      throw error;
    }
  }

  /**
   * Find best match using fuzzy string matching
   * @param searchTitles - Array of titles to try matching (main title, English title, synonyms)
   * @param results - Search results from MangaKatana
   */
  private findBestMatch(
    searchTitles: string[],
    results: MangaKatanaSearchResult[]
  ): MangaKatanaSearchResult | null {
    if (results.length === 0) return null;

    let bestMatch: MangaKatanaSearchResult | null = null;
    let highestScore = 0;

    // Try each search title
    for (const searchQuery of searchTitles) {
      const normalizedQuery = this.normalizeTitle(searchQuery);
      // Titre sans aucune lettre latine : il « égalerait » tout autre titre dans ce cas.
      if (!normalizedQuery) continue;
      const queryWords = normalizedQuery.split(/\s+/).filter(w => w.length > 0);
      const isSingleWord = queryWords.length === 1;
      
      for (const result of results) {
        const normalizedTitle = this.normalizeTitle(result.title);
        
        // Pour les titres à 1 mot, exiger une correspondance exacte
        if (isSingleWord) {
          if (normalizedTitle === normalizedQuery) {
            console.log(`[DEBUG] Perfect exact match found for single word "${searchQuery}": ${result.title}`);
            return result;
          }

          // Vérifier aussi le slug dans l'URL
          try {
            const slugMatch = result.url.match(/\/manga\/([^/?#.]+)/i);
            if (slugMatch && slugMatch[1]) {
              const rawSlug = decodeURIComponent(slugMatch[1]).replace(/[-_]+/g, ' ');
              const normalizedSlug = this.normalizeTitle(rawSlug);
              if (normalizedSlug === normalizedQuery) {
                console.log(`[DEBUG] Exact slug match found for single word "${searchQuery}": ${result.title} (slug: ${rawSlug})`);
                return result;
              }
            }
          } catch {
            // Ignore URL parsing errors and continue
          }

          console.log(`[DEBUG] Skipping "${result.title}" (normalized: "${normalizedTitle}") - not an exact match for "${normalizedQuery}"`);
          continue;
        }
        
        // Pour les titres multi-mots, utiliser la similarité
        const score = this.calculateSimilarity(normalizedQuery, normalizedTitle);

        console.log(`[DEBUG] Match score for "${result.title}" vs "${searchQuery}": ${score.toFixed(2)}`);

        if (score > highestScore) {
          highestScore = score;
          bestMatch = result;
        }
      }
      
      // If we found a good match with this title, stop searching
      if (highestScore >= 0.7) {
        console.log(`[DEBUG] Strong match found with "${searchQuery}", stopping search`);
        break;
      }
    }

    // Pour les titres multi-mots, seuil de 0.4 pour accepter un match
    if (highestScore >= 0.4) {
      console.log(`[DEBUG] Best match found with score: ${highestScore.toFixed(2)}`);
      return bestMatch;
    }

    console.log(`[DEBUG] No match above threshold (best score: ${highestScore.toFixed(2)})`);
    return null;
  }

  /**
   * Verify if a manga page matches the search criteria by checking alternative titles
   * @param mangaUrl - URL of the manga page
   * @param allTitleVariants - All title variants (main, English, synonyms) to check against
   * @param identity - Auteurs et titre d'origine, pour écarter une homonyme
   *
   * ⚠️ Renvoie AUSSI le HTML de la page téléchargée : l'appelant en extrait directement
   * les chapitres. Auparavant cette méthode jetait la page après lecture et
   * `getChapters` refaisait immédiatement le même GET — un aller-retour complet gaspillé
   * sur chaque match direct, donc précisément sur le chemin productif de la source.
   * `html` est `null` quand la page n'a pas pu être lue : la vérification accorde alors
   * le bénéfice du doute (`matched: true`), et l'appelant retombe sur le fetch.
   */
  private async verifyMangaMatch(
    mangaUrl: string,
    allTitleVariants: string[],
    identity?: SeriesIdentity
  ): Promise<{ matched: boolean; html: string | null }> {
    try {
      await this.waitForSlot("page");
      console.log(`[DEBUG] Verifying manga match for: ${mangaUrl}`);
      
      const response = await fetch(mangaUrl, {
      
        signal: scraperSignal(),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5",
          Connection: "keep-alive",
        },
      });

      if (!response.ok) {
        console.warn(`[DEBUG] Failed to fetch manga page for verification: ${response.status}`);
        return { matched: true, html: null }; // Assume it's valid if we can't verify
      }

      const html = await response.text();
      const $ = cheerio.load(html);

      if (this.isWrongPage(html, mangaUrl, allTitleVariants, identity)) return { matched: false, html };

      // Extract alternative titles from .alt_name
      // Format: "尾守つみきと奇日常。 ; Ogami Tsumiki to Kinichijou. ; Tsumiki Ogami's Not-So-Ordinary Life"
      const altNameElement = $('.alt_name');
      
      if (altNameElement.length === 0) {
        console.log(`[DEBUG] No .alt_name found, accepting match`);
        return { matched: true, html }; // No alt names to check, accept the match
      }

      const altNamesText = altNameElement.text().trim();
      console.log(`[DEBUG] Found alt_name: ${altNamesText}`);

      // Split by semicolon and trim each title
      const alternativeTitles = altNamesText
        .split(';')
        .map(title => title.trim())
        .filter(title => title.length > 0);

      console.log(`[DEBUG] Parsed ${alternativeTitles.length} alternative titles`);

      // Also get the main title from the page
      const mainTitle = $('.info .heading').text().trim() || $('h1').first().text().trim();
      if (mainTitle) {
        alternativeTitles.unshift(mainTitle);
        console.log(`[DEBUG] Main title from page: ${mainTitle}`);
      }

      // Use all title variants for comparison (includes main title, English title, and synonyms)
      const originals = [...allTitleVariants, identity?.nativeTitle ?? ""];
      if (alternativeTitles.some((alt) => originals.some((title) => isSameTitle(alt, title)))) {
        return { matched: true, html };
      }
      // Sans lettre latine, un titre normalisé est vide et « égalerait » tous les autres.
      const searchTitles = allTitleVariants.map(t => this.normalizeTitle(t)).filter(Boolean);

      console.log(`[DEBUG] Checking against ${searchTitles.length} search title variants`);

      // Check if any alternative title matches any search title
      for (const altTitle of alternativeTitles) {
        const normalizedAltTitle = this.normalizeTitle(altTitle);
        if (!normalizedAltTitle) continue;
        
        for (const searchTitle of searchTitles) {
          // Check for exact match
          if (normalizedAltTitle === searchTitle) {
            console.log(`[DEBUG] ✓ Exact match found: "${altTitle}" matches "${searchTitle}"`);
            return { matched: true, html };
          }

          // Check for high similarity
          const similarity = this.calculateSimilarity(normalizedAltTitle, searchTitle);
          if (similarity >= 0.7) {
            console.log(`[DEBUG] ✓ High similarity match: "${altTitle}" vs "${searchTitle}" (score: ${similarity.toFixed(2)})`);
            return { matched: true, html };
          }
        }
      }

      console.log(`[DEBUG] ✗ No matching alternative titles found`);
      return { matched: false, html };
    } catch (error) {
      console.error(`[DEBUG] Error verifying manga match:`, error);
      return { matched: true, html: null }; // Assume it's valid if there's an error
    }
  }

  /** HTML de la page d'une série. Une page vide est un refus du site, donc une erreur. */
  private async fetchPage(
    mangaUrl: string,
    { missingIsEmpty = false } = {}
  ): Promise<string> {
    try {
      await this.waitForSlot("page");
      console.log(`Fetching chapters from: ${mangaUrl}`);

      const response = await fetch(mangaUrl, {
        signal: scraperSignal(),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5",
          Connection: "keep-alive",
        },
      });

      // Page connue mais retirée ou renommée : à l'appelant de relancer une recherche.
      if (missingIsEmpty && (response.status === 404 || response.status === 410)) {
        return "";
      }

      if (!response.ok) {
        throw new Error(`Failed to fetch manga page: ${response.status}`);
      }

      const html = await response.text();
      if (html.trim().length === 0) {
        throw new Error("Manga page is blank (rate limited)");
      }
      return html;
    } catch (error) {
      console.error("Error fetching chapters:", error);
      throw error;
    }
  }

  /**
   * Parse chapters from manga page HTML
   */
  private parseChapters(html: string): ScrapedChapter[] {
    const $ = cheerio.load(html);
    const chapters: ScrapedChapter[] = [];

    try {
      // MangaKatana uses .chapters .chapter for chapter list
      const chapterElements = $('.chapters .chapter');

      console.log(`[DEBUG] Found ${chapterElements.length} chapters with selector: .chapters .chapter`);

      if (chapterElements.length === 0) {
        console.warn("[DEBUG] No chapters found with selector .chapters .chapter");
        return [];
      }

      const entries = chapterElements.toArray().flatMap((element) => {
        const $el = $(element);

        const $link = $el.find('a').first();
        const href = $link.attr("href");
        if (!href) return [];

        const link = href.startsWith("http")
          ? href
          : `${this.baseUrl}${href.startsWith("/") ? "" : "/"}${href}`;
        const number = this.extractChapterNumber($link.text().trim() || $el.text().trim(), link);
        return number ? [{ $el, link, ...number }] : [];
      });

      // Un numéro, un chapitre. Celui que le site numérote lui-même passe avant un bonus au
      // numéro déduit ; entre bonus, le plus ancien (`/c85.1` avant `/c85.10`, même nombre).
      const ordered = [
        ...entries.filter((entry) => entry.explicit),
        ...entries.filter((entry) => !entry.explicit).reverse(),
      ];
      const seenLinks = new Set<string>();
      const seenNumbers = new Set<number>();
      for (const { $el, link, value } of ordered) {
        if (seenLinks.has(link) || seenNumbers.has(value)) continue;
        seenLinks.add(link);
        seenNumbers.add(value);
        chapters.push({
          chapter_number: value,
          link,
          release_date: this.extractReleaseDate($el),
        });
      }

      // Sort by chapter number (descending)
      chapters.sort((a, b) => b.chapter_number - a.chapter_number);

      console.log(`[DEBUG] Total unique chapters found: ${chapters.length}`);
      return chapters;
    } catch (error) {
      console.error("[ERROR] Failed to parse chapters:", error);
      throw error;
    }
  }

  /**
   * Numéro du chapitre : celui écrit après « Chapter » (`explicit`), sinon celui du lien
   * (`/c189.6`).
   *
   * 🔴 Aucun autre nombre du libellé ne compte. « Vol.23 Bonus Story » était lu 23, et
   * prenait la place du vrai chapitre 23 ; « Halloween 2018 Extra » était lu 2018 et
   * coupait les alertes de la série. À l'inverse le libellé prime quand il est explicite :
   * « Chapter 315.01 » a pour lien `/c315.1`.
   *
   * `/v3c0` : la source range par tome et recommence à chaque tome. Sans « Chapter », le
   * tome est alors le seul repère.
   */
  private extractChapterNumber(
    label: string,
    link: string
  ): { value: number; explicit: boolean } | null {
    const written = label.match(/\bch(?:ap\w*)?\.?\s*(\d+(?:\.\d+)?)/i)?.[1];
    if (written) return { value: parseFloat(written), explicit: true };

    const deduced =
      link.match(/\/c(\d+(?:\.\d+)?)(?:-[^/]*)?$/i)?.[1] ?? link.match(/\/v(\d+)c[^/]*$/i)?.[1];
    return deduced ? { value: parseFloat(deduced), explicit: false } : null;
  }

  /**
   * Extract release date from element
   */
  private extractReleaseDate($el: cheerio.Cheerio): string | null {
    try {
      // Look for common date elements
      const dateSelectors = [
        '.date',
        '.time',
        '.release-date',
        'time',
        '[datetime]',
        '.update_time',
      ];

      for (const selector of dateSelectors) {
        const $dateEl = $el.find(selector).first();
        if ($dateEl.length > 0) {
          // Look for datetime attribute
          const datetime = $dateEl.attr('datetime');
          if (datetime) {
            return new Date(datetime).toISOString();
          }

          // Otherwise, parse the text
          const dateText = $dateEl.text().trim();
          if (dateText) {
            const date = this.parseRelativeDate(dateText);
            if (date) {
              return date.toISOString();
            }
          }
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Parse relative dates like "2 hours ago", "3 days ago"
   */
  private parseRelativeDate(dateText: string): Date | null {
    const now = new Date();

    // Pattern: "X time_unit ago"
    const patterns = [
      { regex: /(\d+)\s*second[s]?\s*ago/i, unit: 'seconds' },
      { regex: /(\d+)\s*minute[s]?\s*ago/i, unit: 'minutes' },
      { regex: /(\d+)\s*hour[s]?\s*ago/i, unit: 'hours' },
      { regex: /(\d+)\s*day[s]?\s*ago/i, unit: 'days' },
      { regex: /(\d+)\s*week[s]?\s*ago/i, unit: 'weeks' },
      { regex: /(\d+)\s*month[s]?\s*ago/i, unit: 'months' },
      { regex: /(\d+)\s*year[s]?\s*ago/i, unit: 'years' },
    ];

    for (const { regex, unit } of patterns) {
      const match = dateText.match(regex);
      if (match) {
        const value = parseInt(match[1]);
        const date = new Date(now);

        switch (unit) {
          case 'seconds':
            date.setSeconds(date.getSeconds() - value);
            break;
          case 'minutes':
            date.setMinutes(date.getMinutes() - value);
            break;
          case 'hours':
            date.setHours(date.getHours() - value);
            break;
          case 'days':
            date.setDate(date.getDate() - value);
            break;
          case 'weeks':
            date.setDate(date.getDate() - value * 7);
            break;
          case 'months':
            date.setMonth(date.getMonth() - value);
            break;
          case 'years':
            date.setFullYear(date.getFullYear() - value);
            break;
        }

        return date;
      }
    }

    // Try to parse as normal date
    try {
      const parsed = new Date(dateText);
      if (!isNaN(parsed.getTime())) {
        return parsed;
      }
    } catch {
      // Ignore
    }

    return null;
  }

  /**
   * Normalize title for comparison (remove special chars, lowercase, etc.)
   */
  private normalizeTitle(title: string): string {
    return title
      .toLowerCase()
      .replace(/[^\w\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Calculate similarity between two strings using Dice coefficient
   */
  private calculateSimilarity(str1: string, str2: string): number {
    const bigrams1 = this.getBigrams(str1);
    const bigrams2 = this.getBigrams(str2);

    if (bigrams1.size === 0 || bigrams2.size === 0) {
      return str1 === str2 ? 1 : 0;
    }

    const intersection = new Set(
      [...bigrams1].filter(x => bigrams2.has(x))
    );

    return (2 * intersection.size) / (bigrams1.size + bigrams2.size);
  }

  /**
   * Get bigrams from a string for similarity calculation
   */
  private getBigrams(str: string): Set<string> {
    const bigrams = new Set<string>();
    for (let i = 0; i < str.length - 1; i++) {
      bigrams.add(str.substring(i, i + 2));
    }
    return bigrams;
  }
}

// Export singleton instance
export const mangaKatanaScraper = new MangaKatanaScraper();
