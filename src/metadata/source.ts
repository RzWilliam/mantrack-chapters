/**
 * Source des infos de séries : l'API Tenrai, qui publie le catalogue de MyAnimeList au
 * format de Jikan v4. Jikan lui-même est arrêté depuis le 1er octobre 2026.
 *
 * Seul fichier à connaître le fournisseur : en changer, c'est rendre un `SeriesMetadata`
 * depuis une autre adresse. Règles de l'API : https://api.tenrai.org/llms.txt
 */

const BASE_URL = "https://api.tenrai.org/v1";
const TIMEOUT_MS = 20_000;
/** Plafond de l'API : 120 requêtes par minute. Une à la fois, une pause après chaque réponse. */
const PAUSE_MS = 500;
const RETRY_DELAY_MS = 5_000;
const MAX_RETRY_AFTER_MS = 120_000;

export interface Reference {
  mal_id: number;
  type: string;
  name: string;
  url: string;
}

/** Fiche complète, au format de Jikan v4. */
export interface SeriesMetadata {
  mal_id: number;
  title: string;
  title_english: string | null;
  title_japanese: string | null;
  title_synonyms: string[];
  type: string;
  chapters: number | null;
  volumes: number | null;
  status: string;
  published: { from: string | null; to: string | null } | null;
  score: number | null;
  scored_by: number | null;
  rank: number | null;
  popularity: number | null;
  members: number | null;
  favorites: number | null;
  synopsis: string | null;
  background: string | null;
  images: { jpg?: { image_url?: string | null; large_image_url?: string | null; small_image_url?: string | null } } | null;
  authors: Reference[];
  serializations: Reference[];
  genres: Reference[];
  explicit_genres: Reference[];
  themes: Reference[];
  demographics: Reference[];
}

const LISTS = [
  "title_synonyms",
  "authors",
  "serializations",
  "genres",
  "explicit_genres",
  "themes",
  "demographics",
] as const;

/** `fatal` : l'API nous refuse ou nous limite encore après une attente. Insister aggrave. */
export class SourceError extends Error {
  constructor(
    message: string,
    readonly fatal = false
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export class MetadataSource {
  private readyAt = 0;

  constructor(
    private readonly baseUrl = BASE_URL,
    private readonly pauseMs = PAUSE_MS,
    private readonly retryDelayMs = RETRY_DELAY_MS
  ) {}

  /** `null` : la source répond que cette série n'existe pas. Toute panne lève. */
  async getSeries(malId: number): Promise<SeriesMetadata | null> {
    const body = await this.get(`/manga/${malId}`);
    if (body === null) return null;

    // Une fiche à trous n'est pas une fiche : elle compte comme un échec et rien n'est écrit.
    const series = (body as { data?: Partial<SeriesMetadata> }).data;
    if (series?.mal_id !== malId || !series.title || !series.type || !series.status) {
      throw new SourceError("incomplete answer");
    }
    const missing = LISTS.filter((list) => !Array.isArray(series[list]));
    if (missing.length > 0) throw new SourceError(`incomplete answer: ${missing.join(", ")}`);
    return series as SeriesMetadata;
  }

  private async get(path: string, retried = false): Promise<unknown> {
    await sleep(this.readyAt - Date.now());

    let failure: string;
    let delay = this.retryDelayMs;
    let limited = false;
    try {
      const response = await fetch(this.baseUrl + path, {
        headers: { Accept: "application/json", "User-Agent": "mantrack-metadata (+https://www.mantrack.app)" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      if (response.ok) return JSON.parse(text) ?? {};
      if (response.status === 404) return null;

      failure = `HTTP ${response.status}`;
      limited = response.status === 429;
      if (!limited && response.status < 500) throw new SourceError(failure, response.status === 403);
      const retryAfter = Number(response.headers.get("retry-after")) * 1000;
      if (retryAfter > 0) delay = Math.min(retryAfter, MAX_RETRY_AFTER_MS);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      failure = error instanceof SyntaxError ? "answer is not JSON" : "network error or timeout";
    } finally {
      this.readyAt = Date.now() + this.pauseMs;
    }

    if (retried) throw new SourceError(failure, limited);
    await sleep(delay);
    return this.get(path, true);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}
