/**
 * Ce que MyAnimeList sait d'une série, au-delà de ses titres : de quoi reconnaître une
 * homonyme sur la page d'une source.
 */
export interface SeriesIdentity {
  /** Titre dans sa langue d'origine (MyAnimeList `title_japanese`, coréen et chinois compris). */
  nativeTitle?: string | null;
  authors?: string[];
  /** Année de début de parution. */
  startYear?: number | null;
}

/** Ce que la page d'une source dit de la série qu'elle présente. */
export interface PageIdentity {
  titles: string[];
  authors: string[];
}

/** Lettres et chiffres seulement, toutes écritures comprises. */
function lettersOf(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Titre comparable, sans ce qui est entre parenthèses ou chevrons : lecture (« 干物妹〈ひもうと〉 »)
 * ou précision du site (« 二度目の人生を異世界で (Manga) »).
 */
export function titleKey(title: string): string {
  const bare = title.normalize("NFKC").replace(/\([^)]*\)|〈[^〉]*〉|《[^》]*》|【[^】]*】|\[[^\]]*\]/g, "");
  return lettersOf(bare) || lettersOf(title);
}

/** Même titre, dans n'importe quelle écriture. */
export function isSameTitle(a: string, b: string): boolean {
  const key = titleKey(a);
  return key !== "" && key === titleKey(b);
}

/**
 * Mots d'un nom d'auteur, sans accents ni voyelles longues : « Ohtaka, Shinobu »,
 * « Ōtaka Shinobu » et « Otaka Shinobu » donnent les mêmes.
 */
function nameWords(name: string): string[] {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.replace(/o[ouh](?![aeiouy])/g, "o").replace(/uu/g, "u"))
    .filter((word) => word.length > 1);
}

/** Un auteur en commun ? `null` : l'un des deux côtés n'en donne aucun. */
export function sharesAuthor(a: string[], b: string[]): boolean | null {
  // Le nom entier en plus de ses mots : « SankakuHead » et « Sankaku Head » sont le même.
  const wordsAndName = (name: string) => [...nameWords(name), nameWords(name).join("")];
  const known = new Set(a.flatMap(wordsAndName).filter(Boolean));
  const found = b.flatMap(wordsAndName).filter(Boolean);
  if (known.size === 0 || found.length === 0) return null;
  return found.some((word) => known.has(word));
}

const HANGUL = /\p{Script=Hangul}/u;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

/** À partir de ce nombre de mots, deux séries ne portent pas le même titre par hasard. */
const LONG_TITLE_WORDS = 5;

/**
 * La page est-elle celle d'une AUTRE série ?
 *
 * 🔴 Raison d'être : le titre ne suffit pas. « Bastard » (Carnby Kim) prenait la page de
 * « Bastard!! » (Kazushi Hagiwara), au titre identique une fois la ponctuation retirée.
 *
 * Il faut DEUX désaccords : aucun auteur en commun, et le titre d'origine absent de la page.
 * Un seul ne prouve rien (studio au lieu de l'auteur, autre romanisation, titre d'origine
 * non renseigné), et un long titre identique l'emporte sur les deux. Dans le doute la
 * réponse est « non » : une série juste ne doit pas perdre sa source.
 */
export function isOtherSeries(
  page: PageIdentity,
  series: SeriesIdentity | undefined,
  titles: string[] = []
): boolean {
  if (sharesAuthor(series?.authors ?? [], page.authors) !== false) return false;

  const native = series?.nativeTitle?.trim();
  if (!native) return false;
  const longTitles = titles.filter((title) => title.trim().split(/\s+/).length >= LONG_TITLE_WORDS);
  const carriesOne = (known: string[]) => page.titles.some((title) => known.some((k) => isSameTitle(title, k)));
  // Un titre d'origine en lettres latines est aussi celui de l'homonyme : « WIND BREAKER »
  // (Nii Satoru) prenait la page du manhwa. Un titre coréen sur la page les départage.
  if (!NON_LATIN_LETTER.test(native) && page.titles.some((title) => HANGUL.test(title))) {
    return !carriesOne(longTitles);
  }
  return !carriesOne([native, ...longTitles]);
}
