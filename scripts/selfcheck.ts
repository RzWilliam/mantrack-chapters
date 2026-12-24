#!/usr/bin/env node
/**
 * Vérification de la logique du cron, SANS réseau ni base de données.
 *
 * ⚠️ Raison d'être : tout ce qui compte ici est un choix qu'on ne peut pas relire
 * dans un log de production — « cette source est-elle vraiment coupée ? », « cette
 * attente est-elle comptée comme du scraping ? », « une série absente partout est-elle
 * un échec ? ». Chacune de ces réponses a déjà été fausse en production. Elles sont
 * donc figées ici, avec le pourquoi dans le libellé du test.
 *
 * Les scrapers sont remplacés par des doublures : aucun appel sortant, aucune écriture.
 *
 *   npm run selfcheck
 */

// Les clients Supabase se construisent à l'import et exigent ces variables. Les
// valeurs sont bidon : aucune requête n'est émise (les scrapers sont doublés, la
// synchro DB est court-circuitée et les écritures vont à une base en mémoire).
// 🔴 Imposées, et non « à défaut » : un shell qui porte les vraies clés ne doit
// jamais pouvoir faire écrire ce script en production.
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://selfcheck.invalid";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "selfcheck";
process.env.SUPABASE_SERVICE_ROLE_KEY = "selfcheck";

// Délai de repli MangaKatana raccourci : les assertions plus bas vérifient QUAND il
// s'applique, pas sa durée. Lu à l'import du scraper, donc posé ici.
process.env.MANGAKATANA_RETRY_DELAY_MS ||= "120";
// Pas d'écart entre requêtes par défaut : il est testé à part, avec ses propres valeurs.
process.env.MANGAKATANA_SEARCH_INTERVAL_MS = "0";
process.env.MANGAKATANA_REQUEST_INTERVAL_MS = "0";

let failures = 0;
let passed = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name} ${extra === undefined ? "" : JSON.stringify(extra)}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  // Imports dynamiques : ils doivent s'exécuter APRÈS les variables ci-dessus.
  const { buildProviderAlerts, buildRunSummary, buildSaveFailureAlerts, isTotalFailure } =
    await import("../src/lib/runSummary");
  const { Semaphore } = await import("../src/lib/semaphore");
  const { DEFAULT_TIERS, parseTiers, tierFor } = await import("../src/lib/refreshTiers");
  const { dedupeChapters, selectChaptersToUpsert } = await import("../src/lib/chapterDelta");
  const { ScraperManager } = await import("../src/scrapers/scraperManager");
  type ScraperConfig = import("../src/scrapers/types").ScraperConfig;
  type ScrapedChapter = import("../src/types").ScrapedChapter;

  const chapter = (n: number) =>
    ({ chapter_number: n, link: `l${n}`, release_date: null }) as ScrapedChapter;

  /** Manager câblé sur de faux scrapers : aucune requête réseau, aucune base. */
  function fakeManager(behaviour: (name: string) => Promise<ScrapedChapter[]>) {
    const manager = new ScraperManager();
    // Court-circuite la synchro DB : `getEnabledScrapers` n'ira pas interroger Supabase.
    (manager as unknown as { initialized: boolean }).initialized = true;
    const calls: string[] = [];
    const scrapers = (manager as unknown as { scrapers: Map<string, unknown> }).scrapers;
    const configs = (manager as unknown as { configs: Map<string, ScraperConfig> }).configs;
    for (const key of [...scrapers.keys()]) {
      const name = configs.get(key)!.name;
      scrapers.set(key, {
        scrapeChapters: async () => {
          calls.push(name);
          return behaviour(name);
        },
      });
    }
    return { manager, calls };
  }

  console.log("\n— Alertes : strictes par construction, sinon elles finissent coupées");
  const P = (provider: string, attempts: number, empty: number, errors: number) => ({
    provider, attempts, withChapters: attempts - empty - errors, empty, errors,
    chapters: 0, known: 0, knownEmpty: 0, medianMs: 1, p95Ms: 1, maxMs: 1,
  });
  check("échantillon < 50 tentatives : pas d'alerte", buildProviderAlerts([P("A", 49, 0, 49)]).length === 0);
  check("81 % d'erreurs sur 100 : alerte", buildProviderAlerts([P("A", 100, 0, 81)]).length === 1);
  check("80 % pile : pas d'alerte (seuil strict)", buildProviderAlerts([P("A", 100, 0, 80)]).length === 0);
  check("99 % de vides : alerte panne SILENCIEUSE", /silent breakage/.test(buildProviderAlerts([P("A", 100, 99, 0)])[0] ?? ""));
  check("source saine : rien", buildProviderAlerts([P("A", 500, 100, 0)]).length === 0);
  // Chiffres réels du run du 2026-12-22 à 22 h 30 : 98 % et 96 % de vides, sens opposés.
  const covered = (p: ReturnType<typeof P>, known: number, knownEmpty: number) => ({ ...p, known, knownEmpty });
  check("🔴 MangaKatana, 185 vides sur 189 dont des séries qu'elle couvrait : alerte",
    /already covers came back empty/.test(buildProviderAlerts([covered(P("MangaKatana", 189, 185, 0), 170, 166)])[0] ?? ""));
  check("🔴 Rokari, 105 vides sur 109 mais petit catalogue : pas d'alerte",
    buildProviderAlerts([covered(P("Rokari Comics", 109, 105, 0), 4, 0)]).length === 0);
  check("🔴 Rokari, 92 vides sur 93 mais sa seule série couverte répond : pas d'alerte",
    buildProviderAlerts([covered(P("Rokari Comics", 93, 92, 0), 1, 0)]).length === 0);
  check("99 % de vides et la seule série couverte ne répond plus : alerte",
    buildProviderAlerts([covered(P("A", 93, 92, 0), 1, 1)]).length === 1);
  check("moins de 20 séries couvertes : pas d'alerte", buildProviderAlerts([covered(P("A", 60, 19, 0), 19, 19)]).length === 0);
  check("la moitié des séries couvertes, pile : pas d'alerte", buildProviderAlerts([covered(P("A", 100, 20, 0), 40, 20)]).length === 0);

  console.log("\n— Bilan de run");
  const baseSummary = {
    seriesWithChapters: 2000, needingUpdate: 900, processed: 700, skippedForDeadline: 200,
    succeeded: 690, chaptersWritten: 12, newChapters: 3, totalMs: 600_000, concurrency: 8, batchDelayMs: 300,
    updateIntervalHours: 2, providers: [P("Weeb Central", 700, 695, 0)],
    trippedProviders: ["MangaPark"],
    saveFailures: [],
  };
  const withQueue = buildRunSummary({
    ...baseSummary, processed: 900, succeeded: 900,
    mangaDurations: Array(900).fill(5000),
    mangaBusyDurations: Array(900).fill(3000),
    mangaWaitDurations: Array(900).fill(2000),
    sourceConcurrency: 4,
    tierBreakdown: [{ label: "active", intervalHours: 2, candidates: 300 }],
  }).join("\n");
  // 900 × 3 s de scrape utile sur 600 s × 8 workers = 56 %. L'attente (38 %) est à part.
  check("occupation calculée sur le temps UTILE (56 %)", /spent scraping \| 56%/.test(withQueue), withQueue.match(/spent scraping.*/)?.[0]);
  check("🔴 l'attente en file ne gonfle pas l'occupation (38 % à part)", /queued on source limits \| 38%/.test(withQueue));
  check("paliers affichés", /\| active \| 2h \| 300 \|/.test(withQueue));
  check("étiquette de cadence par palier", /Needing update \(per-tier cadence/.test(withQueue));

  const uniform = buildRunSummary({
    ...baseSummary, mangaDurations: [100, 200, 300], mangaBusyDurations: [100, 200, 300],
    mangaWaitDurations: [0, 0, 0], sourceConcurrency: 0, tierBreakdown: [],
  }).join("\n");
  check("séries traitées + reliquat de la deadline", /Processed this run \| 700 \(200 left/.test(uniform));
  check("succès rapportés au TRAITÉ, pas au candidat", /Updated successfully \| 690 \/ 700/.test(uniform));
  check("alerte en tête du bilan", /🔴 \*\*Alerts\*\*/.test(uniform));
  check("coupe-circuit nommé", /Circuit breaker opened.*MangaPark/.test(uniform));
  check("sans limite par source : pas de ligne d'attente", !/queued on source limits/.test(uniform));
  check("sans paliers : ancienne étiquette « >2h »", /Needing update \(>2h/.test(uniform));

  console.log("\n— Sémaphore : la limite par source");
  {
    const semaphore = new Semaphore(2);
    let active = 0, peak = 0;
    await Promise.all(Array.from({ length: 10 }, () => semaphore.run(async () => {
      active++; peak = Math.max(peak, active); await sleep(10); active--;
    })));
    check("jamais plus que la limite en vol", peak === 2, { peak });
    check("tous les jetons rendus", semaphore.pending === 0);
  }
  {
    const semaphore = new Semaphore(1);
    await semaphore.run(async () => { throw new Error("boom"); }).catch(() => {});
    let reused = false;
    await semaphore.run(async () => { reused = true; });
    check("🔴 une exception rend quand même le jeton (sinon le run se fige)", reused);
  }
  {
    const semaphore = new Semaphore(1);
    const waits: number[] = [];
    await Promise.all([
      semaphore.run(async (waited) => { waits.push(waited); await sleep(40); }),
      semaphore.run(async (waited) => { waits.push(waited); }),
    ]);
    check("l'attente du 2e est mesurée", waits[0] < 20 && waits[1] >= 30, { waits });
  }

  console.log("\n— Paliers de cadence");
  {
    const now = Date.parse("2026-08-30T00:00:00Z");
    const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
    check("chapitre d'hier : palier actif (2 h)", tierFor(ago(1), DEFAULT_TIERS, now).intervalHours === 2);
    check("série hebdo en retard de 2 jours : encore active", tierFor(ago(9), DEFAULT_TIERS, now).intervalHours === 2);
    check("bord du palier : 9 jours pile, encore actif", tierFor(ago(9), DEFAULT_TIERS, now).intervalHours === 2);
    check("10 jours : bascule au palier lent", tierFor(ago(10), DEFAULT_TIERS, now).intervalHours === 6);
    check("15 jours : palier lent (6 h)", tierFor(ago(15), DEFAULT_TIERS, now).intervalHours === 6);
    check("2 ans : dormant, PLAFONNÉ à 24 h", tierFor(ago(730), DEFAULT_TIERS, now).intervalHours === 24);
    check("🔴 date inconnue : palier le plus FRÉQUENT (RPC pas encore déployée)", tierFor(null, DEFAULT_TIERS, now).intervalHours === 2);
    check("date illisible : on ne ralentit pas sur une donnée incomprise", tierFor("pas-une-date", DEFAULT_TIERS, now).intervalHours === 2);
    check("date future : palier le plus fréquent", tierFor(ago(-5), DEFAULT_TIERS, now).intervalHours === 2);
    check("CRON_TIERS valide", JSON.stringify(parseTiers("3:1,10:4,*:12")?.map((t) => t.intervalHours)) === "[1,4,12]");
    check("CRON_TIERS sans fourre-tout : refusé", parseTiers("3:1,10:4") === null);
    check("CRON_TIERS fourre-tout mal placé : refusé", parseTiers("*:12,3:1") === null);
    check("CRON_TIERS illisible : refusé (on garde les défauts)", parseTiers("banane") === null);
  }

  console.log("\n— Écriture en delta");
  {
    const scraped = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(chapter);
    /** Base « à jour » : le lien stocké est exactement celui que la source affiche. */
    const stored = (...numbers: number[]) =>
      new Map<number, string | null>(numbers.map((n) => [n, `l${n}`]));
    const upToDate = stored(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);

    let r = selectChaptersToUpsert(scraped, new Map(), 5);
    check("première visite : tout écrit", r.toUpsert.length === 10 && r.skipped === 0);
    r = selectChaptersToUpsert(scraped, upToDate, 5);
    check("rien de neuf : seuls les 5 derniers réécrits (pour release_date)", r.toUpsert.map((c) => c.chapter_number).join() === "6,7,8,9,10" && r.skipped === 5 && r.relinked === 0, r);
    r = selectChaptersToUpsert(scraped, stored(1, 2, 3, 4, 5, 6, 7, 8), 5);
    check("2 nouveaux : nouveaux + fenêtre, sans doublon", r.toUpsert.map((c) => c.chapter_number).join() === "6,7,8,9,10", r);
    r = selectChaptersToUpsert([chapter(50)], stored(1, 2, 3), 5);
    check("🔴 un chapitre absent de la base est TOUJOURS écrit", r.toUpsert.length === 1);
    r = selectChaptersToUpsert(scraped, upToDate, 0);
    check("fenêtre à 0, liens inchangés : plus aucune réécriture", r.toUpsert.length === 0 && r.skipped === 10);
    r = selectChaptersToUpsert([chapter(3), chapter(1), chapter(2)], stored(1, 2, 3), 2);
    check("ordre d'arrivée indifférent", r.toUpsert.map((c) => c.chapter_number).sort().join() === "2,3", r);
    r = selectChaptersToUpsert([chapter(10.5), chapter(10), chapter(11)], stored(10, 10.5, 11), 2);
    check("numéros décimaux gérés", r.toUpsert.map((c) => c.chapter_number).sort((a, b) => a - b).join() === "10.5,11", r);

    // ⚠️ Le cas qui a motivé la comparaison de liens : une série longue, un lien révisé
    // loin derrière la fenêtre. Aucun réglage de `CHAPTER_REFRESH_WINDOW` ne le
    // rattrapait — la fenêtre est positionnelle, donc aveugle par construction.
    const long = Array.from({ length: 100 }, (_, i) => chapter(i + 1));
    const longStored = stored(...long.map((c) => c.chapter_number));

    r = selectChaptersToUpsert(long, longStored, 5);
    check("série de 100, rien ne bouge : 5 écritures, 95 ignorées", r.toUpsert.length === 5 && r.skipped === 95 && r.relinked === 0, r);

    const moved = new Map(longStored).set(7, "https://source/ancien-chapitre-7");
    r = selectChaptersToUpsert(long, moved, 5);
    check("🔴 lien révisé sur le chapitre 7 d'une série de 100 : réécrit", r.toUpsert.some((c) => c.chapter_number === 7) && r.toUpsert.length === 6 && r.relinked === 1, r);

    r = selectChaptersToUpsert(long, moved, 0);
    check("🔴 fenêtre à 0 : le lien révisé reste détecté (la comparaison ne dépend pas d'elle)", r.toUpsert.length === 1 && r.relinked === 1, r);

    const missingLink = new Map(longStored).set(3, null);
    r = selectChaptersToUpsert(long, missingLink, 5);
    check("lien nul en base : la ligne est complétée", r.toUpsert.some((c) => c.chapter_number === 3), r);

    // 🔴 Verrou anti-régression. `release_date` NE DOIT PAS entrer dans la comparaison :
    // sur une source à dates relatives (« 2 days ago »), le parsing la résout contre
    // `Date.now()`, donc elle change à chaque run. La comparer réécrirait tout
    // l'historique en permanence — l'exact problème que le delta corrige.
    const redated = long.map((c) => ({ ...c, release_date: new Date().toISOString() }));
    r = selectChaptersToUpsert(redated, longStored, 5);
    check("🔴 release_date différente à chaque run : ne déclenche AUCUNE réécriture hors fenêtre", r.toUpsert.length === 5 && r.relinked === 0, r);

    // La sonde ne doit remonter que ce que la fenêtre n'aurait pas déjà écrit, sinon
    // elle afficherait un plancher permanent et ne signalerait plus rien.
    const movedRecent = new Map(longStored).set(100, "https://source/ancien-chapitre-100");
    r = selectChaptersToUpsert(long, movedRecent, 5);
    check("sonde `relinked` : ignore la fenêtre, qui réécrit de toute façon", r.toUpsert.length === 5 && r.relinked === 0, r);
  }

  console.log("\n— Weeb Central : une saison qui recommence sa numérotation est ignorée");
  {
    const { dropRestartedSeasons, preferMainLabel, WeebCentralScraper } = await import("../src/scrapers/weebCentralScraper");
    const list = (prefix: string, from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({ title: `${prefix} ${from + i}`, chapter_number: from + i }));
    const summary = (chapters: Array<{ title: string }>) =>
      [...new Set(chapters.map((c) => c.title.replace(/ \d+$/, "")))].join() + ` ${chapters.length}`;

    check("🔴 S2 recommence à 1 : ignorée EN ENTIER, y compris ses numéros au-delà de la S1",
      summary(dropRestartedSeasons([...list("S2 - Chapter", 1, 100), ...list("S1 - Chapter", 1, 80)])) === "S1 - Chapter 80");
    check("première saison sans mention : même règle",
      summary(dropRestartedSeasons([...list("S2 - Episode", 1, 21), ...list("Episode", 1, 86)])) === "Episode 86");
    check("🔴 S2 qui continue la numérotation : tout est gardé",
      dropRestartedSeasons([...list("S2 - Chapter", 81, 120), ...list("S1 - Chapter", 1, 80)]).length === 120);
    check("S2 continue mais S3 recommence : S1 et S2 gardées",
      summary(dropRestartedSeasons([...list("S3 - Chapter", 1, 200), ...list("S2 - Chapter", 81, 120), ...list("S1 - Chapter", 1, 80)])) === "S2 - Chapter,S1 - Chapter 120");
    check("une saison écartée écarte aussi les suivantes",
      summary(dropRestartedSeasons([...list("S3 - Chapter", 101, 150), ...list("S2 - Chapter", 1, 100), ...list("S1 - Chapter", 1, 80)])) === "S1 - Chapter 80");
    check("sans saison : rien n'est retiré, même avec un numéro en double",
      dropRestartedSeasons([...list("Prologue", 1, 16), ...list("Chapter", 1, 20)]).length === 36);

    check("🔴 « Prologue 1 » ne prend pas la place de « Chapter 1 » (Berserk)",
      summary(preferMainLabel([...list("Chapter", 1, 20), ...list("Prologue", 1, 16)])) === "Chapter 20");
    check("un autre libellé aux numéros inédits est gardé (One Punch-Man)",
      summary(preferMainLabel([...list("Official Scans", 169, 180), ...list("Punch", 1, 175)])) === "Official Scans,Punch 180");

    // Bout en bout, sur le vrai scraper : seul le client HTTP est doublé.
    const scraper = new WeebCentralScraper();
    const page = (titles: string[]) => titles.map((title, i) =>
      `<a href="https://weebcentral.com/chapters/ID${i}"><span class="grow"><span>${title}</span></span></a>`).join("");
    (scraper as unknown as { got(): Promise<unknown> }).got = async () => ({
      get: async (url: string) => ({
        body: url.includes("/search/")
          ? `<article class="bg-base-300"><section><a href="https://weebcentral.com/series/X/T"><span class="text-ellipsis">Titre</span></a></section></article>`
          : page(["S2 - Chapter 3", "S2 - Chapter 2", "S2 - Chapter 1", "S1 - Chapter 2", "S1 - Chapter 1"]),
      }),
    });
    const out = await scraper.scrapeChapters("Titre");
    check("🔴 scraper complet : seuls les liens de la S1 sortent",
      out.map((c) => `${c.chapter_number}=${c.link.split("/").pop()}`).join() === "1=ID4,2=ID3" && !("title" in out[0]), out);
  }

  console.log("\n— Séries terminées : suivies tant qu'il manque des chapitres, avec une fin");
  {
    const { listEndedBehind, ENDED_FOLLOW_DAYS } = await import("../src/lib/endedSeries");
    const now = Date.parse("2026-12-23T00:00:00Z");
    const filters: string[] = [];
    const db = {
      from: (table: string) => {
        let mangaId = 0;
        let total = 0;
        const query: Record<string, unknown> = {};
        for (const name of ["select", "in", "gt", "or", "limit"]) query[name] = () => query;
        query.eq = (_: string, id: number) => ((mangaId = id), query);
        query.gte = (column: string, value: string | number) => {
          filters.push(`${column}>=${value}`);
          total = Number(value);
          return query;
        };
        query.then = (resolve: (value: unknown) => void) =>
          resolve({
            error: null,
            data: table === "mangas"
              ? [{ mal_id: 1, chapters: 163 }, { mal_id: 2, chapters: 40 }]
              : ({ 1: [161], 2: [41] } as Record<number, number[]>)[mangaId].filter((n) => n >= total),
          });
        return query;
      },
    };
    const behind = await listEndedBehind(db as never, [1, 2], "mal_id", 24, now);
    check("il manque la fin → suivie ; tout est là → sortie", behind.map((s) => s.mal_id).join() === "1", behind);
    check("🔴 la date de fin borne le suivi, même si l'écart ne se comble jamais",
      ENDED_FOLLOW_DAYS === 180 && filters[0] === "published_to>=2026-06-26", filters);
  }

  console.log("\n— Weeb Central : un titre d'un seul mot n'attrape pas une autre série");
  {
    const { WeebCentralScraper } = await import("../src/scrapers/weebCentralScraper");
    const scraper = new WeebCentralScraper() as unknown as {
      findBestMatch(title: string, results: { id: string; title: string }[], others?: string[]): { title: string } | null;
    };
    const match = (title: string, results: string[], others?: string[]) =>
      scraper.findBestMatch(title, results.map((t) => ({ id: t, title: t })), others)?.title ?? null;

    check("🔴 « X » n'est pas Hunter x Hunter",
      match("X", ["Hunter x Hunter", "xxxHOLIC", "XBlade", "Melty Blood X"], ["X", "X/1999"]) === null);
    check("« X » est trouvé sous son autre titre", match("X", ["Hunter x Hunter", "X/1999"], ["X", "X/1999"]) === "X/1999");
    check("🔴 ni une suite, ni un mot plus long, ni un titre réduit à un mot par ses symboles",
      match("Major", ["Major 2nd"]) === null && match("Bless", ["Konosuba: God's Blessing on This Wonderful World!"]) === null &&
      match("½ Prince", ["The Prince of Tennis"]) === null);
    check("un sous-titre ou un auteur entre parenthèses reste accepté",
      match("Genshiken", ["Genshiken - The Society for the Study of Modern Visual Culture"]) !== null &&
      match("Innocent", ["Tokyo Innocent", "Innocent (SAKAMOTO Shinichi)"]) === "Innocent (SAKAMOTO Shinichi)");
    check("à défaut, le titre d'origine sert (Reborn!)",
      match("Reborn!", ["Katekyo Hitman Reborn!"], ["Katekyou Hitman Reborn!"]) === "Katekyo Hitman Reborn!");
    check("🔴 un titre sans lettre latine ne correspond pas à tout", match("僕", ["Berserk"]) === null);
    check("les titres de plusieurs mots gardent la similarité",
      match("Pick Me Up", ["Pick Me Up, Infinite Gacha"]) !== null && match("Mirai Nikki", ["Berserk"]) === null);
  }

  console.log("\n— Weeb Central : les autres titres sont essayés, et l'auteur départage les homonymes");
  {
    const { WeebCentralScraper } = await import("../src/scrapers/weebCentralScraper");
    type Result = [title: string, author: string, year?: number];
    const run = async (site: Record<string, Result[]>, title: string, english?: string, synonyms: string[] = [], authors: string[] = [], startYear?: number) => {
      const scraper = new WeebCentralScraper();
      const queries: string[] = [];
      let picked: string | null = null;
      (scraper as unknown as { got(): Promise<unknown> }).got = async () => ({
        get: async (url: string) => {
          const { pathname, searchParams } = new URL(url);
          if (!pathname.startsWith("/search/")) {
            picked = decodeURIComponent(pathname.split("/")[2]);
            return { body: `<a href="https://weebcentral.com/chapters/ID"><span class="grow"><span>Chapter 1</span></span></a>` };
          }
          const query = searchParams.get("text") ?? "";
          queries.push(query);
          return {
            body: (site[query] ?? []).map(([name, author, year]) =>
              `<article class="bg-base-300"><section><a href="https://weebcentral.com/series/${encodeURIComponent(name + "|" + author)}/T"><span class="text-ellipsis">${name}</span></a></section>` +
              `<section class="hidden"><div><strong>Year:</strong> <span>${year ?? ""}</span></div><div><strong>Author(s): </strong><span><a>${author}</a>, </span></div></section></article>`).join(""),
          };
        },
      });
      await scraper.scrapeChapters(title, 1, synonyms, english, undefined, { authors, startYear });
      return { picked, queries };
    };

    let r = await run({ "Rent A Girlfriend": [["Rent-A-Girlfriend", "MIYAJIMA Reiji"]] },
      "Kanojo, Okarishimasu", "Rent-A-Girlfriend", [], ["Miyajima, Reiji"]);
    check("🔴 la ponctuation ne cache plus la série (Rent-A-Girlfriend)", r.picked === "Rent-A-Girlfriend|MIYAJIMA Reiji", r);
    r = await run({ "Futari Ecchi": [["Futari Ecchi", "KATSU Aki"]] }, "Futari Ecchi", "Manga Sutra", [], ["Katsu, Aki"]);
    check("rangée sous son titre d'origine : trouvée", r.picked === "Futari Ecchi|KATSU Aki", r);
    r = await run({ "Wind Breaker": [["Wind Breaker", "Jo YongSeuk"], ["Wind Breaker (NII Satoru)", "NII Satoru"]] },
      "Wind Breaker", "Wind Breaker", [], ["Nii, Satoru"]);
    check("🔴 deux séries du même nom : l'auteur départage", r.picked === "Wind Breaker (NII Satoru)|NII Satoru" && r.queries.length === 1, r);
    r = await run({ "Wake Up": [["Wake Up Deadman", "KIM Yong-Hwan"]] }, "Wake Up, Girls!", undefined, [], ["gum"]);
    check("🔴 autre titre ET autre auteur : refusée (Wake Up, Girls!)", r.picked === null, r);
    r = await run({ "Rainbow": [["Rainbow", "ABE George", 2002]] }, "Rainbow", undefined, ["Rainbow Warriors"], ["Kim, Jae-Hwan"], 1993);
    check("🔴 titre court identique, autre auteur, autre époque : refusée (Rainbow)", r.picked === null, r);
    r = await run({ "Rainbow": [["Rainbow", "ABE George"]] }, "Rainbow", undefined, [], ["Kim, Jae-Hwan"], 1993);
    check("🔴 même cas, année absente du site : refusée", r.picked === null, r);
    r = await run({ "Doom Breaker": [["Doom Breaker", "Blue-Deep", 2021]] }, "Doom Breaker", "Doom Breaker", [], ["Cheongdam"], 2021);
    check("auteur écrit autrement, même année : gardée (Doom Breaker)", r.picked === "Doom Breaker|Blue-Deep", r);
    r = await run({ "Golden Time": [["Golden Time (Umechazuke)", "TAKEMIYA Yuyuko"]] }, "Light and Shadow", undefined, ["Golden Time"], ["Ryu Hyang"]);
    check("🔴 un titre court d'un autre auteur ne suffit pas", r.picked === null, r);
    r = await run({ "Citrus": [["Citrus", "SABURO Uta"], ["Citrus+", "SABURO Uta"]] }, "Citrus+", "Citrus+", [], ["Saburo Uta"]);
    check("🔴 « Citrus+ » n'est pas « Citrus »", r.picked === "Citrus+|SABURO Uta", r);
    r = await run({}, "Alpha One", "Beta Two", ["Gamma Three", "Delta Four", "Epsilon Five", "僕のヒーロー"]);
    check("série absente : quatre recherches au plus", r.queries.length === 4, r);
  }

  // Une source liste du plus récent au plus ancien : ici, trois versions du chapitre 1.
  console.log("\n— Numéro en double chez une source : un seul gardé, toujours le même");
  {
    const season = (s: number, n: number) =>
      ({ chapter_number: n, link: `s${s}-${n}`, release_date: null }) as ScrapedChapter;
    const links = (chapters: ScrapedChapter[]) =>
      [...chapters].sort((a, b) => a.chapter_number - b.chapter_number).map((c) => c.link).join();
    const listed = [season(3, 1), season(2, 2), season(2, 1), season(1, 3), season(1, 2), season(1, 1)];

    check("🔴 première visite : la première saison en entier, une entrée par numéro",
      links(dedupeChapters(listed, new Map())) === "s1-1,s1-2,s1-3");
    check("lecture de la base en échec : même choix",
      links(dedupeChapters(listed, null)) === "s1-1,s1-2,s1-3");
    check("une saison ajoutée en tête de liste ne change rien",
      links(dedupeChapters([season(4, 1), ...listed], null)) === "s1-1,s1-2,s1-3");

    const storedLinks = new Map<number, string | null>([[1, "s2-1"], [2, "s1-2"], [3, "s1-3"]]);
    for (const [label, source] of [["", listed], [" (ordre inversé)", [...listed].reverse()]] as const) {
      const kept = dedupeChapters(source, storedLinks);
      const r = selectChaptersToUpsert(kept, storedLinks, 0);
      check(`🔴 le lien déjà en base est gardé : aucune réécriture${label}`,
        kept.length === 3 && r.toUpsert.length === 0 && r.relinked === 0, r);
    }
    check("lien stocké disparu de la source : remplacé par un lien proposé",
      links(dedupeChapters([season(2, 1), season(1, 1)], new Map([[1, "mort"]]))) === "s1-1");
    const rounded = dedupeChapters([51.02, 51.025, 51.03].map(chapter), new Map());
    check("🔴 numéros confondus par l'arrondi de la base (51.025 → 51.03) : un seul gardé",
      rounded.map((c) => c.chapter_number).join() === "51.02,51.03" && links(rounded) === "l51.02,l51.03", rounded);
    check("🔴 un numéro à 3 décimales déjà en base est reconnu, donc pas « nouveau » à chaque run",
      selectChaptersToUpsert(dedupeChapters([chapter(7.125)], null), new Map([[7.13, "l7.125"]]), 0).toUpsert.length === 0);
    check("sans doublon : rien n'est retiré",
      links(dedupeChapters([season(1, 2), season(1, 1)], new Map())) === "s1-1,s1-2");
  }

  // Service réel, clients Supabase réels : seul leur `fetch` est doublé (ils n'utilisent
  // pas `globalThis.fetch`), par une base en mémoire qui refuse comme Postgres un lot contenant deux fois la même clé.
  console.log("\n— Enregistrement en base : doublons et refus, de bout en bout");
  {
    const { ChapterService } = await import("../src/chapterService");
    const { scraperManager } = await import("../src/scrapers/scraperManager");
    const { collectNotifiableMalIds } = await import("../src/lib/appWebhook");
    const { supabase } = await import("../src/lib/supabase");
    const { supabaseAdmin } = await import("../src/lib/supabaseAdmin");

    const rows = new Map<string, { chapter_number: number; link: string }>();
    const refused = new Set<string>();
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const realScrape = scraperManager.scrapeWithAllProviders;
    const fakeDatabase = async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const eq = (key: string) => (url.searchParams.get(key) ?? "").replace(/^eq\./, "");
      if (url.pathname.endsWith("/providers")) {
        if (!url.searchParams.has("chapters.manga_id")) return json({ id: eq("name"), name: eq("name") });
        const names = new Set([...rows.keys()].filter((key) => key.split("|")[1] === eq("chapters.manga_id")).map((key) => key.split("|")[0]));
        return json([...names].map((name) => ({ name, chapters: [{ link: `lien-${name}` }] })));
      }
      if (init?.method !== "POST") {
        const prefix = `${eq("provider_id")}|${eq("manga_id")}|`;
        return json([...rows].filter(([key]) => key.startsWith(prefix)).map(([, row]) => row));
      }
      const batch = JSON.parse(String(init.body)) as Array<{
        provider_id: string; manga_id: number; chapter_number: number; link: string;
      }>;
      const keys = batch.map((c) => `${c.provider_id}|${c.manga_id}|${c.chapter_number}`);
      if (new Set(keys).size < keys.length) {
        return json({ code: "21000", message: "ON CONFLICT DO UPDATE command cannot affect row a second time" }, 500);
      }
      if (refused.has(batch[0].provider_id)) {
        return json({ code: "25006", message: "cannot execute INSERT in a read-only transaction" }, 500);
      }
      batch.forEach((c, i) => rows.set(keys[i], { chapter_number: c.chapter_number, link: c.link }));
      return json(batch, 201);
    };
    for (const client of [supabase, supabaseAdmin]) {
      (client as unknown as { rest: { fetch: typeof fakeDatabase } }).rest.fetch = fakeDatabase;
    }

    const season = (s: number, n: number) => ({ ...chapter(n), link: `s${s}-${n}` });
    const outcome = (results: Array<{ provider: string; chapters: ScrapedChapter[] }>) => {
      scraperManager.scrapeWithAllProviders = async (...args) => {
        knownLinks = args[5];
        return { results, errors: [], attempted: results.length, skipped: [], busyMs: 1, waitedMs: 0 };
      };
    };
    let knownLinks: ReadonlyMap<string, string> | undefined;
    const service = new ChapterService();
    const run = () => service.updateChaptersFromAllProviders(1, "Série", "Manga", 1);
    try {
      outcome([
        { provider: "Weeb Central", chapters: [season(2, 1), season(1, 3), season(1, 2), season(1, 1)] },
        { provider: "MangaDex", chapters: [chapter(1)] },
      ]);
      let out = await run();
      check("🔴 un numéro en double n'empêche plus d'enregistrer les autres chapitres",
        out.success && out.totalNewChapters === 4 && rows.size === 4, out);
      check("… et le lien gardé est celui de la première saison",
        rows.get("Weeb Central|1|1")?.link === "s1-1");
      check("série inconnue : aucun lien transmis aux sources", knownLinks?.size === 0);
      out = await run();
      check("🔴 série connue : un lien par source déjà en base est transmis",
        knownLinks?.size === 2 && knownLinks.get("Weeb Central") === "lien-Weeb Central", [...(knownLinks ?? [])]);
      check("run suivant : aucune nouveauté, même lien",
        out.success && out.totalNewChapters === 0 && rows.get("Weeb Central|1|1")?.link === "s1-1", out);

      rows.clear();
      refused.add("Weeb Central");
      out = await run();
      check("🔴 écriture refusée : la série est en ÉCHEC, donc retentée au run suivant",
        !out.success && out.saveErrors.length === 1 && out.saveErrors[0].provider === "Weeb Central" &&
          /read-only.*25006/.test(out.error ?? ""), out);
      check("… les autres sources sont quand même enregistrées et comptées",
        out.totalNewChapters === 1 && rows.has("MangaDex|1|1"), out);
      check("🔴 … et leurs nouveautés signalées à l'app malgré l'échec",
        collectNotifiableMalIds([{ manga_id: 1, success: out.success, chapters_new: out.totalNewChapters }]).join() === "1");

      const report = buildRunSummary({
        ...baseSummary, mangaDurations: [1], mangaBusyDurations: [1], mangaWaitDurations: [0],
        sourceConcurrency: 0, tierBreakdown: [],
        saveFailures: out.saveErrors.map((f) => ({ title: "Série", ...f })),
      }).join("\n");
      check("🔴 le bilan compte et nomme l'écriture refusée",
        /Database save failures \| 1 \|/.test(report) && /- Série — Weeb Central: .*25006/.test(report) &&
          /> - database: chapters not saved for 1 series/.test(report), report);
      check("aucun refus : aucune alerte", buildSaveFailureAlerts([]).length === 0);
      check("refus partiel : le job ne vire pas au rouge",
        !isTotalFailure({ processed: 1, succeeded: 0, chaptersWritten: out.totalChaptersAdded }));

      refused.add("MangaDex");
      out = await run();
      check("🔴 base qui refuse tout : le job échoue",
        out.saveErrors.length === 2 &&
          isTotalFailure({ processed: 1, succeeded: 0, chaptersWritten: out.totalChaptersAdded }), out);

      refused.clear();
      out = await run();
      check("🔴 au run suivant, les chapitres refusés sont récupérés", out.success && rows.size === 4, out);
    } finally {
      scraperManager.scrapeWithAllProviders = realScrape;
    }
  }

  console.log("\n— Numéros corrigés par la source : retirés sur preuve, jamais en masse");
  {
    const { reviewStaleChapters } = await import("../src/lib/staleChapters");
    const { AsuraComicScraper } = await import("../src/scrapers/asuraComicScraper");
    const { ChapterService } = await import("../src/chapterService");
    const { scraperManager } = await import("../src/scrapers/scraperManager");
    const { supabase } = await import("../src/lib/supabase");
    const { supabaseAdmin } = await import("../src/lib/supabaseAdmin");

    const range = (to: number, from = 1) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const link = (n: number, hash = "6e0e08db") => `https://asurascans.com/comics/reality-quest-${hash}/chapter/${n}`;
    const asura = new AsuraComicScraper() as unknown as {
      parseChapters(html: string, url: string): ScrapedChapter[];
    };
    const page = (numbers: number[], { total = numbers.length, locked = [] as number[], slug = "reality-quest" } = {}) => {
      const chapters = numbers.map((n) => `[0,{"number":[0,${n}],"is_premium":[0,${locked.includes(n)}]}]`);
      const props = `{"chapters":[1,[${chapters}]],"totalChapters":[0,${total}]}`.replace(/"/g, "&quot;");
      const links = numbers.map((n) => `<a href="/comics/${slug}-6e0e08db/chapter/${n}">${n}</a>`).join("");
      return asura.parseChapters(
        `<astro-island props="${props}"></astro-island><div class="divide-y">${links}</div>`,
        `https://asurascans.com/comics/${slug}-6e0e08db`
      );
    };
    const base = (numbers: number[]) => new Map<number, string | null>(numbers.map((n) => [n, link(n, "7de80a82")]));

    let r = reviewStaleChapters(page(range(235)), base(range(240)));
    check("🔴 Reality Quest : Asura revenu de 240 à 235, les cinq numéros en trop sont retirables",
      r.stale.join() === "236,237,238,239,240" && r.held.length === 0, r);
    r = reviewStaleChapters(page(range(235), { total: 240 }), base(range(240)));
    check("🔴 page partielle (moins de chapitres que le total annoncé) : rien n'est retirable",
      r.stale.length === 0 && r.held.length === 5 && r.reason === "no proof", r);
    r = reviewStaleChapters(page(range(236), { locked: [236] }), base(range(236)));
    check("chapitre repassé en accès payant : toujours listé, donc gardé", r.stale.length === 0 && r.held.length === 0, r);
    r = reviewStaleChapters(page(range(235), { slug: "another-quest" }), base(range(240)));
    check("🔴 page d'une AUTRE série : ne prouve rien sur celle-ci", r.stale.length === 0, r);
    r = reviewStaleChapters(page(range(65)), base(range(223)));
    check("🔴 source qui a retiré 158 chapitres sur 223 : au-delà du plafond, tout est gardé",
      r.stale.length === 0 && r.held.length === 158 && r.reason === "too many at once", r);

    const at = (n: number, id: string) => ({ chapter_number: n, link: id, release_date: null }) as ScrapedChapter;
    r = reviewStaleChapters([at(1, "a"), at(922, "b")], new Map([[1, "a"], [922, "b"], [923, "b"]]));
    check("🔴 même lien désormais sous un autre numéro : preuve suffisante sans liste complète",
      r.stale.join() === "923" && r.movedTo === 922, r);
    r = reviewStaleChapters([at(1, "a"), at(3, "c")], new Map([[1, "a"], [2, "b"], [3, "c"], [4, "d"]]));
    check("🔴 numéro simplement absent : jamais retiré, signalé seulement s'il dépasse le dernier listé",
      r.stale.length === 0 && r.held.join() === "4", r);

    // Base en mémoire : juste ce que lit et écrit le retrait.
    const day = 24 * 60 * 60 * 1000;
    let stored: Array<{ id: string; chapter_number: number; link: string; updated_at: string }> = [];
    let marker = 240;
    let markerBroken = false;
    const seed = (absentForMs: number) => {
      marker = 240;
      stored = range(240).map((n) => ({
        id: `id${n}`, chapter_number: n, link: link(n),
        updated_at: new Date(Date.now() - (n > 235 ? absentForMs : 0)).toISOString(),
      }));
    };
    const json = (body: unknown, status = 200) =>
      new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const fakeDatabase = async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const listOf = (value: string | null) => (value?.match(/\((.*)\)/)?.[1] ?? "").split(",");
      if (url.pathname.endsWith("/providers")) {
        return json(url.searchParams.has("chapters.manga_id") ? [] : { id: "asura", name: "Asura" });
      }
      if (url.pathname.endsWith("/series_notify_state")) {
        if (markerBroken) return json({ message: "permission denied" }, 403);
        const above = marker > Number(url.searchParams.get("last_notified_chapter")?.replace("gt.", ""));
        if (method === "GET") return json(above ? [{ last_notified_chapter: marker }] : []);
        if (above) marker = JSON.parse(String(init?.body)).last_notified_chapter;
        return json(null, 204);
      }
      if (method === "DELETE") {
        const ids = new Set(listOf(url.searchParams.get("id")));
        stored = stored.filter((row) => !ids.has(row.id));
        return json(null, 204);
      }
      if (method === "POST") return json(JSON.parse(String(init?.body)), 201);
      const filter = url.searchParams.get("chapter_number");
      const numbers = new Set(listOf(filter).map(Number));
      let rows = stored.filter((row) =>
        !filter || (filter.startsWith("not.") ? !numbers.has(row.chapter_number) : numbers.has(row.chapter_number)));
      if (url.searchParams.get("order") === "chapter_number.desc") rows = [...rows].reverse();
      const limit = Number(url.searchParams.get("limit"));
      return json(limit ? rows.slice(0, limit) : rows);
    };
    for (const client of [supabase, supabaseAdmin]) {
      (client as unknown as { rest: { fetch: typeof fakeDatabase } }).rest.fetch = fakeDatabase;
    }
    const realScrape = scraperManager.scrapeWithAllProviders;
    scraperManager.scrapeWithAllProviders = async () => ({
      results: [{ provider: "Asura", chapters: page(range(235)) }],
      errors: [], attempted: 1, skipped: [], busyMs: 1, waitedMs: 0,
    });
    const run = (max: number | null) => {
      const service = new ChapterService();
      if (max !== null) service.enableRetirement(max);
      return service.updateChaptersFromAllProviders(151157, "Reality Quest", "Manhwa", 151157);
    };
    try {
      seed(3 * day);
      let out = await run(100);
      check("🔴 absents depuis 3 jours : retirés, et le repère de notification redescend au vrai dernier",
        stored.length === 235 && marker === 235 && out.retirements?.[0]?.marker?.to === 235, out.retirements);
      const report = buildRunSummary({
        ...baseSummary, mangaDurations: [1], mangaBusyDurations: [1], mangaWaitDurations: [0],
        sourceConcurrency: 0, tierBreakdown: [],
        retirements: (out.retirements ?? []).map((e) => ({ title: "Reality Quest", ...e })),
      }).join("\n");
      check("… et le bilan nomme la série, la source, les numéros et le repère",
        report.includes("- Reality Quest (151157) — Asura: 236, 237, 238, 239, 240 — notification marker 240 → 235"), report);

      seed(day);
      out = await run(100);
      check("🔴 absents depuis 1 jour : gardés, la source peut les remettre", stored.length === 240 && marker === 240, out.retirements);
      seed(3 * day);
      out = await run(4);
      check("🔴 plafond du run atteint : rien n'est retiré, et c'est dit",
        stored.length === 240 && out.retirements?.[0]?.reason === "run limit reached", out.retirements);
      out = await run(null);
      check("🔴 sans activation (l'application) : aucun retrait", stored.length === 240 && out.retirements?.length === 0, out.retirements);

      markerBroken = true;
      out = await run(100);
      const { buildRetirementAlerts } = await import("../src/lib/runSummary");
      check("🔴 repère non redescendu : une alerte, la série deviendrait muette",
        buildRetirementAlerts((out.retirements ?? []).map((e) => ({ title: "Reality Quest", ...e }))).length === 1, out.retirements);
    } finally {
      scraperManager.scrapeWithAllProviders = realScrape;
    }
  }

  console.log("\n— Ordonnancement des sources : identique à la logique dupliquée d'avant");
  {
    const reference = (enabled: ScraperConfig[], normalizedType: string) => {
      const prioritized: ScraperConfig[] = [];
      for (const config of enabled) {
        if (config.type === "multiple") prioritized.unshift(config);
        else if (config.type === normalizedType) prioritized.push(config);
      }
      return prioritized;
    };
    const manager = new ScraperManager();
    const all = manager.getAvailableScrapers();
    for (const type of ["manga", "manhwa", "unknown"]) {
      const actual = (manager as unknown as { orderScrapersForType(c: ScraperConfig[], t: string): ScraperConfig[] })
        .orderScrapersForType(all, type).map((c) => c.name);
      const expected = reference(all, type).map((c) => c.name);
      check(`ordre inchangé pour « ${type} »`, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
    }
  }

  console.log("\n— Synchro des providers : une requête, pas des milliers");
  {
    const manager = new ScraperManager() as unknown as {
      syncWithDatabase(): Promise<void>; ensureInitialized(): Promise<void>; initialized: boolean;
    };
    let calls = 0;
    manager.syncWithDatabase = async () => { calls++; await sleep(20); manager.initialized = true; };
    await Promise.all(Array.from({ length: 24 }, () => manager.ensureInitialized()));
    check("24 appels concurrents : 1 seule requête", calls === 1, calls);
    await manager.ensureInitialized();
    check("une fois initialisé : plus aucune requête", calls === 1, calls);
  }
  {
    const manager = new ScraperManager() as unknown as {
      syncWithDatabase(): Promise<void>; ensureInitialized(): Promise<void>;
    };
    let calls = 0;
    // Le vrai `syncWithDatabase` avale ses erreurs et rend la main sans marquer
    // `initialized` : c'est CE cas qui rejouait la requête à chaque appel.
    manager.syncWithDatabase = async () => { calls++; };
    await Promise.all(Array.from({ length: 24 }, () => manager.ensureInitialized()));
    for (let i = 0; i < 100; i++) await manager.ensureInitialized();
    check("🔴 synchro en échec : cooldown, pas 124 requêtes", calls === 1, calls);
  }

  console.log("\n— Orchestration bout en bout (scrapers doublés)");
  {
    const { manager } = fakeManager(async () => [chapter(1), chapter(2)]);
    const out = await manager.scrapeWithAllProviders("Série", "manga");
    check("5 sources compatibles répondent", out.results.length === 5 && out.attempted === 5, out.attempted);
    check("aucune erreur, aucune source écartée", out.errors.length === 0 && out.skipped.length === 0);
    check("waitedMs nul sans limite par source", out.waitedMs === 0);
  }
  {
    const { manager } = fakeManager(async (name) => {
      if (name === "MangaDex") throw new Error("HTTP 503");
      return [chapter(1)];
    });
    const out = await manager.scrapeWithAllProviders("Série", "manga");
    check("la source en panne est isolée, les autres passent", out.results.length === 4 && out.errors.length === 1);
    check("l'erreur est nommée et son message conservé", out.errors[0]?.provider === "MangaDex" && out.errors[0]?.message === "HTTP 503", out.errors[0]);
  }
  {
    const { manager } = fakeManager(async () => []);
    const out = await manager.scrapeWithAllProviders("Série", "manga");
    check("🔴 tout vide SANS exception : 0 résultat mais 0 erreur (série absente, pas panne)",
      out.results.length === 0 && out.errors.length === 0 && out.attempted === 5, out);
  }
  {
    const { manager } = fakeManager(async () => { throw new Error("down"); });
    const out = await manager.scrapeWithAllProviders("Série", "manga");
    check("🔴 tout casse : attempted === errors.length, l'échec est détectable",
      out.attempted === 5 && out.errors.length === 5, { attempted: out.attempted, errors: out.errors.length });
  }
  {
    const { manager } = fakeManager(async () => [chapter(1)]);
    manager.enableSourceLimits(1);
    let inFlight = 0, peak = 0;
    const scrapers = (manager as unknown as { scrapers: Map<string, unknown> }).scrapers;
    for (const key of [...scrapers.keys()]) {
      scrapers.set(key, { scrapeChapters: async () => {
        inFlight++; peak = Math.max(peak, inFlight); await sleep(40); inFlight--; return [chapter(1)];
      } });
    }
    const [a, b] = await Promise.all([
      manager.scrapeWithAllProviders("A", "manga"),
      manager.scrapeWithAllProviders("B", "manga"),
    ]);
    check("limite 1/source tenue sur 2 séries concurrentes", peak === 5, { peak });
    check("l'attente est mesurée pour la série en file", Math.max(a.waitedMs, b.waitedMs) >= 30, { a: a.waitedMs, b: b.waitedMs });
    check("🔴 l'attente n'entre PAS dans busyMs", Math.max(a.busyMs, b.busyMs) < 80, { a: a.busyMs, b: b.busyMs });
  }
  {
    const { manager, calls } = fakeManager(async (name) => {
      if (name === "MangaDex") throw new Error("down");
      return [chapter(1)];
    });
    manager.enableCircuitBreaker(3);
    for (let i = 0; i < 3; i++) await manager.scrapeWithAllProviders(`S${i}`, "manga");
    check("coupé après 3 erreurs consécutives", manager.trippedProviders().join() === "MangaDex", manager.trippedProviders());
    const before = calls.filter((c) => c === "MangaDex").length;
    const out = await manager.scrapeWithAllProviders("S4", "manga");
    check("plus aucun appel à la source coupée", calls.filter((c) => c === "MangaDex").length === before);
    check("elle est signalée dans skipped, attempted retombe à 4", out.skipped.join() === "MangaDex" && out.attempted === 4, out);
    check("les autres sources continuent", out.results.length === 4);
  }
  {
    const { manager } = fakeManager(async () => { throw new Error("down"); });
    manager.enableCircuitBreaker(1);
    await manager.scrapeWithAllProviders("S0", "manga");
    const out = await manager.scrapeWithAllProviders("S1", "manga");
    check("🔴 toutes coupées : attempted=0 MAIS skipped non vide (l'appelant doit voir l'échec)",
      out.attempted === 0 && out.skipped.length === 5, { attempted: out.attempted, skipped: out.skipped.length });
  }

  // ⚠️ Ces deux assertions gardent un choix INVISIBLE dans le HTML : Asura et
  // Rokari publient le dernier chapitre en accès payant quelques heures/jours
  // avant de le libérer. Le remonter ferait annoncer un chapitre illisible —
  // et, la base l'ayant enregistré, sa libération ne déclencherait plus rien.
  // Chez Asura le verrou n'est même PAS dans le DOM (badge ajouté par React
  // après hydratation) : le seul signal est le JSON des props de l'îlot Astro.
  // D'où des fixtures plutôt qu'une relecture de sélecteurs.
  console.log("\n— Chapitres payants : jamais remontés");
  {
    const { AsuraComicScraper } = await import("../src/scrapers/asuraComicScraper");
    const { rokariComicsScraper } = await import("../src/scrapers/wpComicScraper");

    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const asuraChapter = (n: number, premium: boolean, until: string) =>
      `[0,{"number":[0,${n}],"is_premium":[0,${premium}],"early_access_until":[0,"${until}"]}]`;

    // `props` en apostrophes : c'est l'encodage Astro (`[type, valeur]`) qu'on
    // veut figer ici, pas l'échappement des entités HTML.
    const asuraHtml =
      `<astro-island props='{"chapters":[1,[` +
      `${asuraChapter(12, true, future)},${asuraChapter(11, false, past)}` +
      `]]}'></astro-island>` +
      `<div class="divide-y">` +
      `<a href="/comics/x-1/chapter/12">Chapter 12</a>` +
      `<a href="/comics/x-1/chapter/11">Chapter 11</a>` +
      `</div>`;

    const asura = new AsuraComicScraper() as unknown as {
      parseChapters(html: string, url: string): ScrapedChapter[];
    };
    const asuraOut = asura.parseChapters(asuraHtml, "https://asurascans.com/comics/x-1");
    check("🔴 Asura : le chapitre en accès anticipé est écarté (verrou lisible dans l'îlot Astro seulement)",
      asuraOut.length === 1 && asuraOut[0].chapter_number === 11,
      asuraOut.map((c) => c.chapter_number));

    const rokariLi = (n: number, paid: boolean) =>
      `<li data-num="${n}"><div class="chbox"><div class="eph-num">` +
      `<a href="https://rokaricomics.com/s-chapter-${n}/">` +
      `<span class="chapternum">Chapter ${n}</span>` +
      `<span class="chapterdate">August 24, 2026</span></a></div>` +
      (paid ? `<span class="text-gold">100</span>` : "") +
      `</div></li>`;

    const rokari = rokariComicsScraper as unknown as {
      extractChapters(html: string): ScrapedChapter[];
    };
    const rokariOut = rokari.extractChapters(
      `<div id="chapterlist"><ul>${rokariLi(9, true)}${rokariLi(8, false)}</ul></div>`
    );
    check("🔴 Rokari : le chapitre à pièces est écarté, y compris par le filet générique de la stratégie 3",
      rokariOut.length === 1 && rokariOut[0].chapter_number === 8,
      rokariOut.map((c) => c.chapter_number));

    // MangaDex : les chapitres « Official Publisher » (K Manga, MANGA Plus…) ne sont
    // qu'un lien vers l'éditeur, gratuit seulement pour les derniers numéros et pour
    // un temps. Le feed est filtré par `includeExternalUrl=0` ; on simule ici un
    // serveur qui l'IGNORE, pour vérifier que le garde-fou client suffit seul.
    const { MangaDexScraper } = await import("../src/scrapers/mangadexScraper");
    const mdJson = (body: unknown) =>
      ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
    const mdChapter = (id: string, chapter: string, externalUrl: string | null) => ({
      id,
      attributes: { chapter, publishAt: "2026-09-01T00:00:00+00:00", externalUrl, pages: externalUrl ? 0 : 20 },
    });
    const realFetch = globalThis.fetch;
    const mdUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      mdUrls.push(url);
      if (url.includes("/manga?title=")) {
        return mdJson({ data: [{ id: "md-1", attributes: { title: { en: "Blue Lock" }, altTitles: [], links: { mal: "114745" } } }] });
      }
      return mdJson({
        data: [
          mdChapter("ext-150", "150", "https://kmanga.kodansha.com/title/10008/episode/1"),
          mdChapter("scan-150", "150", null),
          mdChapter("ext-151", "151", "https://kmanga.kodansha.com/title/10008/episode/2"),
        ],
      });
    }) as typeof fetch;
    try {
      const mdOut = await new MangaDexScraper().scrapeChapters("Blue Lock", 114745);
      check("🔴 MangaDex : le paramètre includeExternalUrl=0 est bien envoyé au feed",
        mdUrls.some((u) => u.includes("/feed?") && u.includes("includeExternalUrl=0")), mdUrls);
      check("🔴 MangaDex : un chapitre « Official Publisher » est écarté même si le serveur ne filtre pas",
        mdOut.length === 1 && mdOut[0].chapter_number === 150 && mdOut[0].link.endsWith("/scan-150"),
        mdOut);

      mdUrls.length = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        mdUrls.push(url.searchParams.get("title") ?? "feed");
        if (url.pathname !== "/manga") return mdJson({ data: [mdChapter("c1", "1", null)] });
        const found = url.searchParams.get("title") === "heaven official's blessing";
        return mdJson({ data: [{ id: "md", attributes: { title: { en: "T" }, altTitles: [], links: { mal: found ? "140765" : "1" } } }] });
      }) as typeof fetch;
      const byEnglish = await new MangaDexScraper().scrapeChapters("Tian Guan Cifu", 140765, [], "Heaven Official's Blessing");
      check("🔴 MangaDex : trouvée sous son titre anglais, sans jamais accepter un autre MAL ID",
        byEnglish.length === 1 && mdUrls.join() === "tian guan cifu,heaven official's blessing,feed", mdUrls);
      mdUrls.length = 0;
      check("MangaDex : série absente, aucun chapitre et pas de requête en double",
        (await new MangaDexScraper().scrapeChapters("Blue Lock", 2, [], "Blue Lock")).length === 0 && mdUrls.join() === "blue lock", mdUrls);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ⚠️ Ce que ces assertions gardent : MangaKatana payait un `sleep(5000)` avant TOUTE
  // recherche de repli, y compris après une page « aucun résultat » parfaitement
  // valide — donc sur la majorité des séries. D'où une médiane de 5,4 s contre <750 ms
  // pour les autres sources, et ~74 % du temps de scraping d'un run pour 11 % de
  // résultats utiles. Le repli lui-même doit RESTER (c'est lui qui trouve les séries
  // indexées sous leur titre anglais) : c'est le délai, et lui seul, qui devient
  // conditionnel. Les deux moitiés sont testées, sinon « optimiser » reviendrait à
  // supprimer le repli sans que rien ne le signale.
  console.log("\n— MangaKatana : le délai anti-rate-limit ne se paie plus sur chaque série");
  {
    const { MangaKatanaScraper } = await import("../src/scrapers/mangaKatanaScraper");

    // Doublure minimale plutôt qu'une vraie `Response` : le scraper lit `redirect:
    // 'manual'` et n'utilise que status / headers.get('location') / text().
    const fakeResponse = (init: { status: number; body?: string; location?: string }) =>
      ({
        status: init.status,
        ok: init.status >= 200 && init.status < 300,
        headers: {
          get: (k: string) =>
            k.toLowerCase() === "location" ? init.location ?? null : null,
        },
        text: async () => init.body ?? "",
      }) as unknown as Response;

    // Page « aucun résultat » LÉGITIME : le gabarit complet du site, liste vide.
    // C'est sa taille qui la distingue d'une « blank 200 » (cf. BLANK_SEARCH_HTML_CHARS).
    const fullEmptyPage = `<html><body>${"<p>x</p>".repeat(3000)}<div id="book_list"></div></body></html>`;
    const mangaPage =
      `<html><body><div class="info"><h1 class="heading">English Title</h1></div>` +
      `<div class="alt_name">English Title ; Titre VO</div>` +
      `<div class="chapters"><div class="chapter">` +
      `<a href="/manga/x.1/c5">Chapter 5</a></div></div></body></html>`;

    const realFetch = globalThis.fetch;
    let urls: string[] = [];
    const stub = (handler: (url: string) => Response) => {
      urls = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        return handler(url);
      }) as typeof fetch;
    };

    try {
      stub(() => fakeResponse({ status: 200, body: fullEmptyPage }));
      let startedAt = Date.now();
      await new MangaKatanaScraper().scrapeChapters("Titre VO", undefined, undefined, "English Title");
      const cleanElapsed = Date.now() - startedAt;
      check("🔴 le repli sur le titre anglais a TOUJOURS lieu (recall inchangé)",
        urls.length === 2 && urls[1].includes("English"), urls);
      check("page complète sans résultat : le repli part sans attendre",
        cleanElapsed < 100, { cleanElapsed });

      stub(() => fakeResponse({ status: 200, body: "" }));
      startedAt = Date.now();
      const blankError = await new MangaKatanaScraper()
        .scrapeChapters("Titre VO", undefined, undefined, "English Title")
        .then(() => null, (error: Error) => error.message);
      const blankElapsed = Date.now() - startedAt;
      check("🔴 réponse BLANCHE : le délai anti-rate-limit s'applique encore",
        blankElapsed >= 100 && urls.length === 2, { blankElapsed, urls: urls.length });
      check("🔴 encore blanche après le repli : une ERREUR, jamais « série absente »",
        /rate limited/.test(blankError ?? ""), blankError);

      // Le site limite le débit de sa recherche, et le total des requêtes.
      const starts: number[] = [];
      stub(() => { starts.push(Date.now()); return fakeResponse({ status: 200, body: fullEmptyPage }); });
      const spaced = new MangaKatanaScraper(60);
      await Promise.all(["A", "B", "C"].map((t) => spaced.scrapeChapters(t)));
      check("🔴 trois séries en parallèle : les recherches partent espacées, pas ensemble",
        starts.length === 3 && starts[1] - starts[0] >= 55 && starts[2] - starts[0] >= 115, starts);

      starts.length = 0;
      stub((url) => {
        starts.push(Date.now());
        return url.includes("?search=")
          ? fakeResponse({ status: 301, location: "https://mangakatana.com/manga/x.2" })
          : fakeResponse({ status: 200, body: mangaPage });
      });
      const paced = new MangaKatanaScraper(0, 60);
      await Promise.all([
        paced.scrapeChapters("A", undefined, undefined, undefined, "https://mangakatana.com/manga/a.1/c1"),
        paced.scrapeChapters("B", undefined, undefined, undefined, "https://mangakatana.com/manga/b.1/c1"),
        paced.scrapeChapters("English Title"),
      ]);
      check("🔴 pages, recherche et vérification partagent la même file : jamais deux requêtes ensemble",
        starts.length === 4 && starts.every((t, i) => t - starts[0] >= i * 60 - 5), starts);

      const known = "https://mangakatana.com/manga/x.1/c4";
      stub(() => fakeResponse({ status: 200, body: mangaPage }));
      let direct = await new MangaKatanaScraper().scrapeChapters("Titre VO", undefined, undefined, undefined, known);
      check("🔴 série déjà en base : sa page est lue directement, sans recherche",
        urls.join() === "https://mangakatana.com/manga/x.1" && direct.length === 1, urls);

      stub((url) => url.includes("?search=")
        ? fakeResponse({ status: 301, location: "https://mangakatana.com/manga/x.2" })
        : url.endsWith("x.1") ? fakeResponse({ status: 404 }) : fakeResponse({ status: 200, body: mangaPage }));
      direct = await new MangaKatanaScraper().scrapeChapters("English Title", undefined, undefined, undefined, known);
      check("page connue disparue (404) : la recherche reprend la main",
        direct.length === 1 && urls.some((u) => u.includes("?search=")), urls);

      stub(() => fakeResponse({ status: 200, body: "" }));
      const blankPage = await new MangaKatanaScraper().scrapeChapters("T", undefined, undefined, undefined, known)
        .then(() => null, (error: Error) => error.message);
      check("page connue blanche : une erreur, et pas de recherche en plus",
        /rate limited/.test(blankPage ?? "") && urls.length === 1, { blankPage, urls });

      stub(() => fakeResponse({ status: 200, body: fullEmptyPage }));
      await new MangaKatanaScraper().scrapeChapters("T", undefined, undefined, undefined, "https://ailleurs.invalid/manga/x.1/c4");
      check("lien d'un autre site : ignoré", urls.length === 1 && urls[0].includes("?search="), urls);

      stub((url) =>
        url.includes("?search=")
          ? fakeResponse({ status: 301, location: "https://mangakatana.com/manga/x.1" })
          : fakeResponse({ status: 200, body: mangaPage })
      );
      const chapters = await new MangaKatanaScraper().scrapeChapters("Titre VO", undefined, undefined, "English Title");
      check("🔴 match direct : la page du manga n'est téléchargée qu'UNE fois (la vérification la rendait, getChapters la re-téléchargeait)",
        urls.filter((u) => u.includes("/manga/")).length === 1, urls);
      check("… et ses chapitres sortent bien de cette page-là",
        chapters.length === 1 && chapters[0].chapter_number === 5,
        chapters.map((c) => c.chapter_number));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // Cas réels relevés le 2026-12-24 sur les 1576 pages suivies.
  console.log("\n— MangaKatana : le numéro d'un bonus vient de son lien, jamais d'un autre nombre");
  {
    const { MangaKatanaScraper } = await import("../src/scrapers/mangaKatanaScraper");
    const parse = (list: Array<[path: string, label: string]>) => {
      const rows = list.map(([path, label]) => `<div class="chapter"><a href="/manga/x.1/${path}">${label}</a></div>`);
      const chapters = (
        new MangaKatanaScraper() as unknown as { parseChapters(html: string): ScrapedChapter[] }
      ).parseChapters(`<div class="chapters">${rows.join("")}</div>`);
      return Object.fromEntries(chapters.map((c) => [c.chapter_number, c.link.split("/").pop()]));
    };

    let read = parse([["c189.6", "Vol.23 Bonus Story 2"], ["c189", "Chapter 189"], ["c23", "Chapter 23: Title"]]);
    check("🔴 bonus de tome : il prend le numéro du lien et rend sa place au vrai chapitre 23",
      read[23] === "c23" && read[189.6] === "c189.6", read);
    read = parse([["c23.6", "Halloween 2018 Extra"], ["c96.5", "Chapter: Valentine's Short (2019)"]]);
    check("🔴 une année n'est pas un numéro (Sasaki and Miyano, Takagi-san)",
      read[23.6] === "c23.6" && read[96.5] === "c96.5" && Object.keys(read).length === 2, read);
    read = parse([["c315.1", "Chapter 315.01: Turn Back The Pendulum"], ["c0.5", "vol.1 Chapter 0: Start"]]);
    check("numéro écrit après « Chapter » : il prime sur le lien (Bleach)", read[315.01] === "c315.1" && read[0] === "c0.5", read);
    read = parse([["c23", "Chapitre 23: Titre"], ["c44-v2", "Chapter 44"], ["c12", "Round 12"], ["c0", "Oneshot"]]);
    check("autres libellés du site : inchangés", read[23] === "c23" && read[44] === "c44-v2" && read[12] === "c12" && read[0] === "c0", read);
    read = parse([["v2c0", "Vol.2"], ["v1c0", "Vol.1"], ["v10c5", "Vol.10 Chapter 5"]]);
    check("série rangée par tome : le tome reste le repère (Devilman)", read[1] === "v1c0" && read[2] === "v2c0" && read[5] === "v10c5", read);
    read = parse([["c23", "Vol.4 Extra"], ["c23-v2", "Chapter 23"]]);
    check("même numéro : le chapitre numéroté par le site passe avant un bonus", read[23] === "c23-v2", read);
    read = parse([["c85.10", "Vol.18 Special 4"], ["c85.1", "Vol.18 Special"]]);
    check("bonus c85.10 et c85.1, même nombre : le premier paru reste", read[85.1] === "c85.1", read);
  }

  console.log("\n— MangaKatana : une homonyme n'est pas la série");
  {
    const { isOtherSeries } = await import("../src/lib/seriesIdentity");
    const { MangaKatanaScraper } = await import("../src/scrapers/mangaKatanaScraper");
    const carnby = { nativeTitle: "후레자식", authors: ["Kim, Carnby", "Hwang, Youngchan"] };
    const other = (titles: string[], authors: string[], nativeTitle: string | null, expected: string[], ours: string[] = []) =>
      isOtherSeries({ titles, authors }, { nativeTitle, authors: expected }, ours);

    check("🔴 Bastard (Carnby Kim) n'est pas Bastard!! (Hagiwara)",
      isOtherSeries({ titles: ["Bastard!!", "BASTARD!! -暗黒の破壊神-"], authors: ["Hagiwara Kazushi"] }, carnby, ["Bastard"]));
    check("🔴 Wind Breaker (Nii) n'est pas le manhwa, même avec un titre d'origine en lettres latines",
      other(["Wind Breaker", "윈드브레이커"], ["Jo Yong Seok"], "WIND BREAKER", ["Nii, Satoru"], ["Wind Breaker"]));
    check("titre d'origine en lettres latines, sans titre coréen sur la page : gardée",
      !other(["Gangsta.", "ギャングスタ"], ["Kosuke"], "GANGSTA.", ["Kohske"], ["Gangsta."]));
    check("même auteur, titre d'origine absent de la page : gardée", !other(["Planetes"], ["Yukimura Makoto"], "プラネテス ΠΛΑΝΗΤΕΣ", ["Yukimura, Makoto"]));
    check("autre auteur affiché mais même titre d'origine : gardée", !other(["Solo", "나 혼자만"], ["Studio"], "나 혼자만", ["Chugong"]));
    check("nom collé ou séparé (SankakuHead) : le même", !other(["Umaru"], ["Sankaku Head"], "干物妹", ["SankakuHead"]));
    check("romanisation « Ohtaka » / « Ōtaka » : le même", !other(["Magi"], ["Ōtaka Shinobu"], "マギ", ["Ohtaka, Shinobu"]));
    check("lecture entre chevrons, précision entre parenthèses : même titre",
      !other(["干物妹!うまるちゃん (Manga)"], ["Quelqu'un"], "干物妹〈ひもうと〉! うまるちゃん", ["Autre"]));
    check("long titre identique : même série malgré l'auteur affiché",
      !other(["The Idolm@ster 2: The World Is All One!!"], ["Bandai Namco Games"], "アイドルマスター2", ["Yuuyuu"], ["The iDOLM@STER 2: The World Is All One!!"]));
    check("🔴 auteur ou titre d'origine inconnu : dans le doute, gardée",
      !other(["Bastard!!"], [], "후레자식", ["Kim, Carnby"]) && !other(["Bastard!!"], ["Hagiwara"], null, ["Kim, Carnby"]) &&
      !isOtherSeries({ titles: ["Bastard!!"], authors: ["Hagiwara"] }, undefined));

    const page = (title: string, author: string, alt: string, chapters: number) =>
      `<h1 class="heading">${title}</h1><div class="alt_name">${alt}</div><div class="authors"><a class="author">${author}</a></div>` +
      `<div class="chapters">${Array.from({ length: chapters }, (_, i) => `<div class="chapter"><a href="c${i + 1}">Chapter ${i + 1}</a></div>`).join("")}</div>`;
    const pages: Record<string, string> = {
      "bastard.1": page("Bastard!!", "Hagiwara Kazushi", "バスタード", 3),
      "bastard.2": page("Bastard", "Carnby Kim", "후레자식", 2),
    };
    let searchResults = ["bastard.1", "bastard.2"];
    let reads: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const slug = url.split("/manga/")[1];
      reads.push(slug ?? "search");
      const body = slug ? pages[slug]
        : `${"<p>x</p>".repeat(3000)}<div id="book_list">${searchResults.map((s) => `<div class="item"><div class="title"><a href="/manga/${s}">${s === "bastard.1" ? "Bastard!!" : "Bastard"}</a></div></div>`).join("")}</div>`;
      return { status: 200, ok: true, headers: { get: () => null }, text: async () => body } as unknown as Response;
    }) as typeof fetch;
    const scrape = (known?: string) => {
      reads = [];
      return new MangaKatanaScraper().scrapeChapters("Bastard", undefined, undefined, undefined, known, carnby);
    };
    try {
      check("🔴 la recherche passe à la page suivante quand la première est une homonyme", (await scrape()).length === 2, reads);
      const wrong = "https://mangakatana.com/manga/bastard.1/c3";
      check("🔴 page déjà suivie mais d'une autre série : quittée, sans être relue",
        (await scrape(wrong)).length === 2 && reads.join() === "bastard.1,search,bastard.2", reads);
      check("page déjà suivie et juste : une seule requête",
        (await scrape("https://mangakatana.com/manga/bastard.2/c1")).length === 2 && reads.length === 1, reads);
      pages["bastard.3"] = page("Bastard Days", "Carnby Kim", "바스타드", 4);
      searchResults = ["bastard.1", "bastard.3"];
      check("🔴 après une page écartée, une autre série du même auteur ne la remplace pas", (await scrape()).length === 0, reads);
      searchResults = ["bastard.1"];
      check("🔴 seule l'homonyme existe : aucun chapitre plutôt que les siens", (await scrape()).length === 0, reads);
      check("sans auteurs connus : choix par le titre, comme avant",
        (await new MangaKatanaScraper().scrapeChapters("Bastard")).length === 3);
      check("🔴 titre sans lettre latine : il n'égale pas tous les autres",
        (await new MangaKatanaScraper().scrapeChapters("후레자식")).length === 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n— Asura : la série vient de sa liste complète, jamais d'un titre ressemblant");
  {
    const { AsuraComicScraper } = await import("../src/scrapers/asuraComicScraper");
    type Listed = { slug: string; title: string; alt_titles?: string[]; author?: string; artist?: string };
    // Même encodage que le site : [0, valeur] ou [1, [éléments]].
    const wrap = (value: unknown): unknown =>
      Array.isArray(value) ? [1, value.map(wrap)]
        : value !== null && typeof value === "object"
          ? [0, Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wrap(v)]))]
          : [0, value];
    const island = (props: Record<string, unknown>) => {
      const encoded = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, wrap(v)]));
      return `<astro-island props="${JSON.stringify(encoded).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></astro-island>`;
    };
    const listed: Listed[][] = [
      [
        { slug: "pick-me-up-infinite-gacha", title: "Pick Me Up, Infinite Gacha", alt_titles: ["픽 미 업!", "Pick Me Up!"], author: "Hermod", artist: "REDICE Studio" },
        { slug: "sss-class-gacha-hunter", title: "SSS-Class Gacha Hunter", alt_titles: ["SSS급 죽어야 사는 헌터", "SSS-Class Revival Hunter"], author: "Shin Noah", artist: "FANSIA" },
        { slug: "mr-devourer-please-act-like-a-final-boss", title: "Mr Devourer, Please Act Like a Final Boss", alt_titles: ["보스 몹답게 행동하세요, 스왈로우 씨"], author: "LelTree" },
        { slug: "raising-villains-the-right-way", title: "Raising Villains the Right Way", alt_titles: ["악당들의 후원자가 되었다"], author: "Bomhan Bangul" },
      ],
      [
        { slug: "sss-class-suicide-hunter", title: "SSS-Class Suicide Hunter", alt_titles: ["SSS급 죽어야 사는 헌터"], author: "Shin Noah,신노아", artist: "Mintaka Kim" },
        { slug: "starting-today-im-a-player", title: "Starting Today, I’m a Player", alt_titles: ["오늘부터 플레이어 (Novel)"], author: "Gavinge" },
        { slug: "helmut-the-forsaken-child", title: "Helmut: The Forsaken Child", alt_titles: ["Helmut (Honyo)", "헬무트"], author: "Honyo" },
        { slug: "demon-king", title: "Demon King", alt_titles: ["마제", "Majeh"], author: "Ra In-Soo", artist: "undefined" },
        { slug: "necromancer-academys-genius-summoner", title: "Necromancer Academy's Genius Summoner", author: "undefined" },
        { slug: "existence", title: "Existence", alt_titles: ["Existence存在"], author: "Kurashina Ryou" },
        { slug: "leveling-with-the-gods", title: "Level Up with the Gods", author: "Black Ajin" },
        { slug: "the-great-mage-returns-after-4000-years", title: "The Great Mage Returns After 4000 Years", alt_titles: ["4000년 만에 귀환한 대마도사"], author: "Barnicle" },
      ],
    ];
    let reads: string[] = [];
    let broken: "" | "status" | "markup" = "";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      reads.push(url.pathname + url.search);
      if (url.pathname === "/browse") {
        if (broken === "status") return new Response("", { status: 403 });
        if (broken === "markup") return new Response("<p>nouvelle page</p>");
        const series = listed[Number(url.searchParams.get("page")) - 1];
        return new Response(island({
          initialSeries: series.map((s) => ({ ...s, public_url: `/comics/${s.slug}-6e0e08db` })),
          initialTotalPages: listed.length,
          totalCount: listed.flat().length,
        }));
      }
      return new Response(
        island({ chapters: [{ number: 1, is_premium: false }, { number: 2, is_premium: true }], totalChapters: 2 }) +
          `<div class="divide-y"><a href="${url.pathname}/chapter/2">2</a><a href="${url.pathname}/chapter/1">1</a></div>`
      );
    }) as typeof fetch;

    const asura = new AsuraComicScraper();
    const find = async (title: string, native: string, authors: string[] = [], synonyms: string[] = []) => {
      const chapters = await asura.scrapeChapters(title, undefined, synonyms, undefined, undefined, { nativeTitle: native, authors });
      return chapters[0]?.link.match(/comics\/(.+)-6e0e08db/)?.[1] ?? null;
    };
    try {
      const chapters = await asura.scrapeChapters("Pick Me Up", 154587, ["Pick Me Up!", "Infinite Gacha"], undefined, undefined,
        { nativeTitle: "픽 미 업!", authors: ["Wasakbasak", "Hermod"] });
      check("🔴 Pick Me Up est trouvée (« me » et « up » étaient jetés, « pick » seul ne suffisait plus)",
        chapters.length === 1 && chapters[0].link.includes("pick-me-up-infinite-gacha"), chapters);
      check("le chapitre payant reste écarté", chapters.every((c) => c.chapter_number !== 2), chapters);
      check("la liste est lue en entier", reads.filter((r) => r.startsWith("/browse")).length === listed.length, reads);
      reads = [];
      check("titre coréen identique : trouvée malgré un autre titre anglais et un auteur transcrit autrement",
        (await find("The Archmage Returns After 4000 Years", "4000년 만에 귀환한 대마도사", ["Nakhasan"])) === "the-great-mage-returns-after-4000-years");
      check("🔴 la liste n'est pas relue pour chaque série", reads.length === 1 && !reads[0].startsWith("/browse"), reads);
      check("🔴 SSS-Class Revival Hunter : la page qui porte son titre, pas « Gacha Hunter » aux titres mélangés",
        (await find("SSS-Class Revival Hunter", "SSS급 죽어야 사는 헌터", ["Bill K", "Sinnoa"], ["SSS-Class Suicide Hunter"])) === "sss-class-suicide-hunter");
      check("… et « Gacha Hunter » revient à sa série, reconnue au titre affiché",
        (await find("The SSS-Rank Hunter's Lucky Draw", "뽑기로 강해진 SSS급 헌터", ["Sampyeonjapga"], ["SSS-Class Gacha Hunter"])) === "sss-class-gacha-hunter");
      check("🔴 I Was the Final Boss ne prend plus « Mr Devourer »", (await find("I Was the Final Boss", "보스였음", ["Lucks"], ["I Used to Be a Boss"])) === null);
      check("🔴 Being Raised by Villains ne prend plus « Raising Villains the Right Way »",
        (await find("Being Raised by Villains", "악당들에게 키워지는 중입니다", ["Ja, Eunhyang"], ["I'm Being Raised by Villains"])) === null);
      check("🔴 How Did I Become the Princess? ne prend plus « Starting Today, I'm a Player »",
        (await find("How Did I Become the Princess?", "오늘부터 황녀?!", ["Niwe"], ["Starting From Today, I'm a Princess?!"])) === null);
      check("🔴 titre coréen très court : ne suffit pas, « Helmut » (1996) n'est pas « The Forsaken Child »",
        (await find("Helmut", "헬무트", ["Kwon, Gyo-jung"])) === null);
      check("🔴 titre court contredit par le titre coréen de la page : refusé",
        (await find("Demon Lord", "마왕", ["Kim, Namjae"], ["Demon King"])) === null);
      check("… mais accepté avec un auteur en commun",
        (await find("Majeh", "魔帝 -마제-", ["Kim, Jae-Hwan", "Na, In-Soo"], ["Demon King"])) === "demon-king");
      check("titre court que rien ne contredit : gardé", (await find("Existence", "존재", ["Kwang Jin"])) === "existence");
      check("page sans autre titre : trouvée malgré un « and the » de différence",
        (await find("Necromancer Academy and the Genius Summoner", "네크로맨서 학교의 소환천재", ["Iljesagyeok"])) === "necromancer-academys-genius-summoner");
      check("page sans autre titre : le titre affiché suffit s'il est assez long",
        (await find("Level Up with the Gods", "신과 함께 레벨업", ["Heuk Ain"])) === "leveling-with-the-gods");

      for (const kind of ["status", "markup"] as const) {
        const scraper = new AsuraComicScraper();
        broken = kind;
        const failed = await scraper.scrapeChapters("Existence").then(() => false, () => true);
        broken = "";
        check(`🔴 liste ${kind === "status" ? "refusée" : "illisible"} : une erreur, pas « série absente », et l'essai suivant repart`,
          failed && (await scraper.scrapeChapters("Existence")).length === 1);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  {
    console.log("\n— Webhook applicatif : un confort qui ne doit jamais coûter le run");
    const {
      buildWebhookAlerts,
      buildWebhookSummary,
      collectNotifiableMalIds,
      notifyApp,
    } = await import("../src/lib/appWebhook");

    const R = (manga_id: number, success: boolean, chapters_new?: number) => ({
      manga_id, success, chapters_new,
    });

    const ids = collectNotifiableMalIds([
      R(3, true, 2),
      R(1, true, 0),      // traitée, rien de NEUF : la très grande majorité des cas
      R(2, true, 1),
      R(4, false),        // en échec : rien n'a été écrit
      R(3, true, 5),      // même série revue : un seul id
      R(5, true, undefined),
    ]);
    check("🔴 seules les séries ayant du NEUF sont signalées", ids.join() === "2,3", ids);

    // 🔴 Le piège qui a motivé ce champ : une série où rien n'a bougé fait quand même
    // écrire 5 lignes (la fenêtre de rafraîchissement). Se fier au nombre de lignes
    // écrites enverrait tout le catalogue traité, toutes les 30 min.
    const untouched = selectChaptersToUpsert(
      Array.from({ length: 100 }, (_, i) => chapter(i + 1)),
      new Map(Array.from({ length: 100 }, (_, i) => [i + 1, `l${i + 1}`])),
      5
    );
    check("🔴 série INCHANGÉE : 5 lignes réécrites mais AUCUNE nouveauté",
      untouched.toUpsert.length === 5 && untouched.inserted === 0, untouched);
    check("… donc elle n'est PAS signalée à l'app",
      collectNotifiableMalIds([R(9, true, untouched.inserted)]).length === 0);

    const withNew = selectChaptersToUpsert(
      Array.from({ length: 101 }, (_, i) => chapter(i + 1)),
      new Map(Array.from({ length: 100 }, (_, i) => [i + 1, `l${i + 1}`])),
      5
    );
    check("un chapitre 101 inédit : 1 seule nouveauté (pas 5)",
      withNew.inserted === 1 && withNew.toUpsert.length === 5, withNew);
    check("… et là elle est signalée",
      collectNotifiableMalIds([R(9, true, withNew.inserted)]).join() === "9");

    // Les variables sont lues à l'appel (et non à l'import) : c'est ce qui rend ce
    // test possible, et c'est aussi ce qui permet de les poser tard dans le workflow.
    const realFetch = globalThis.fetch;
    const restoreEnv = { url: process.env.APP_WEBHOOK_URL, secret: process.env.APP_WEBHOOK_SECRET };
    try {
      delete process.env.APP_WEBHOOK_URL;
      delete process.env.APP_WEBHOOK_SECRET;
      globalThis.fetch = (async () => {
        throw new Error("le webhook ne doit PAS partir sans configuration");
      }) as typeof fetch;

      let out = await notifyApp([1, 2, 3]);
      check("🔴 variables absentes : aucun appel, saut SILENCIEUX (fork, exécution locale)",
        out.status === "skipped" && buildWebhookAlerts(out).length === 0, out);

      process.env.APP_WEBHOOK_URL = "   ";
      process.env.APP_WEBHOOK_SECRET = "s3cret";
      out = await notifyApp([1]);
      check("URL vide (variable posée mais non renseignée) : saut aussi", out.status === "skipped", out);

      process.env.APP_WEBHOOK_URL = "https://app.invalid/hook";

      let calls: Array<{ auth: string; method: string; body: Record<string, unknown> }> = [];
      const stub = (respond: (n: number) => Promise<Response>) => {
        let n = 0;
        globalThis.fetch = (async (_url: string, init: RequestInit) => {
          calls.push({
            auth: String((init.headers as Record<string, string>).Authorization),
            method: String(init.method),
            body: JSON.parse(String(init.body)),
          });
          return respond(n++);
        }) as unknown as typeof fetch;
      };
      const sentIdsOf = (c: (typeof calls)[number]) => c.body.manga_ids as number[];
      const ok = async () => new Response("", { status: 202 });

      calls = [];
      out = await notifyApp([]);
      check("rien d'écrit ce run : pas de POST à vide", out.status === "skipped" && calls.length === 0, out);

      calls = [];
      stub(ok);
      out = await notifyApp([7, 8]);
      check("🔴 corps réduit aux SEULS mal_id — dépôt public, aucune donnée utilisateur ne doit fuir",
        JSON.stringify(Object.keys(calls[0].body)) === '["manga_ids"]' &&
          JSON.stringify(sentIdsOf(calls[0])) === "[7,8]", calls[0].body);
      check("POST, jeton porté en Bearer",
        calls[0].method === "POST" && calls[0].auth === "Bearer s3cret", calls[0].auth);
      check("bilan : nombre d'ids envoyés", /App webhook \| 2 ids in 1 batch/.test(buildWebhookSummary(out).join("\n")));

      calls = [];
      stub(ok);
      const many = Array.from({ length: 1201 }, (_, i) => i + 1);
      out = await notifyApp(many);
      check("🔴 découpé en lots de 500 max, un POST par lot",
        calls.length === 3 && calls.map((c) => sentIdsOf(c).length).join() === "500,500,201",
        calls.map((c) => sentIdsOf(c).length));
      check("aucun id perdu au découpage", out.sentIds === 1201 && out.status === "sent", out);

      calls = [];
      stub(async (n) => (n === 1 ? new Response("", { status: 500 }) : ok()));
      out = await notifyApp(many);
      check("un lot en erreur n'annule pas les autres", calls.length === 3 && out.sentIds === 701, out);
      check("… et ce demi-échec devient une annotation, jamais un throw",
        out.status === "partial" && buildWebhookAlerts(out).length === 1, out);

      calls = [];
      globalThis.fetch = (async () => {
        throw new Error("boom");
      }) as typeof fetch;
      out = await notifyApp([1]);
      check("🔴 webhook injoignable : on repart avec un échec décrit, sans exception",
        out.status === "failed" && buildWebhookAlerts(out).length === 1, out);

      process.env.APP_WEBHOOK_URL = "https://secret-app.invalid/very-secret-path";
      out = await notifyApp([1]);
      check("🔴 l'URL n'apparaît JAMAIS dans le motif (logs publics)",
        !JSON.stringify(out).includes("secret-app") && !buildWebhookSummary(out).join().includes("secret-app"), out);
    } finally {
      globalThis.fetch = realFetch;
      process.env.APP_WEBHOOK_URL = restoreEnv.url;
      process.env.APP_WEBHOOK_SECRET = restoreEnv.secret;
      if (restoreEnv.url === undefined) delete process.env.APP_WEBHOOK_URL;
      if (restoreEnv.secret === undefined) delete process.env.APP_WEBHOOK_SECRET;
    }
  }

  console.log(
    failures === 0
      ? `\n✅ ${passed} assertions, aucune en échec`
      : `\n❌ ${failures} échec(s) sur ${passed + failures} assertions`
  );
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("\n❌ selfcheck crashed:", error);
  process.exit(1);
});
