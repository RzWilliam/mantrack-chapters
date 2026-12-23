#!/usr/bin/env node
/**
 * Vérification de la mise à jour des infos de séries, SANS réseau ni base.
 *
 * L'API est remplacée par un `fetch` simulé et la base par une table en mémoire qui
 * enregistre l'ordre des écritures.
 *
 *   npm run selfcheck
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { linkChanges, metadataChanges } from "../src/metadata/mapping";
import { isFailedRun, runMetadataRefresh, type MetadataRunResult } from "../src/metadata/run";
import { MetadataSource, SourceError, type SeriesMetadata } from "../src/metadata/source";
import { MetadataStore } from "../src/metadata/store";

let failures = 0;
let passed = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) passed++;
  else failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}`, ok ? "" : JSON.stringify(extra) ?? "");
}

const ref = (mal_id: number, name: string) => ({ mal_id, type: "manga", name, url: "" });
const series = (over: Partial<SeriesMetadata> = {}): SeriesMetadata => ({
  mal_id: 2,
  title: "Berserk",
  title_english: "Berserk",
  title_japanese: "ベルセルク",
  title_synonyms: ["Berserk: The Prototype"],
  type: "Manga",
  chapters: 380,
  volumes: 42,
  status: "Publishing",
  published: { from: "1989-08-25T00:00:00+00:00", to: null },
  score: 9.46,
  scored_by: 10,
  rank: 1,
  popularity: 1,
  members: 100,
  favorites: 5,
  synopsis: "Guts",
  background: "Award",
  images: { jpg: { image_url: "a.jpg", large_image_url: "al.jpg", small_image_url: "at.jpg" } },
  authors: [ref(1868, "Miura, Kentarou")],
  serializations: [ref(2, "Young Animal")],
  genres: [ref(1, "Action"), ref(14, "Horror")],
  explicit_genres: [],
  themes: [ref(58, "Gore")],
  demographics: [ref(41, "Seinen")],
  ...over,
});
const emptied = series({
  title_english: null, title_japanese: "", title_synonyms: [], type: "One-shot", chapters: null,
  volumes: 0, published: null, score: null, scored_by: null, rank: null, popularity: null,
  members: 0, favorites: null, synopsis: "", background: null, images: null, authors: [],
  serializations: [], genres: [], themes: [], demographics: [],
});

/** Base réduite à ce que `save` utilise. `refuse` : écriture refusée, au format « méthode table ». */
function fakeDatabase(refuse?: string) {
  const writes: string[] = [];
  const row: Record<string, unknown> = {
    ...metadataChanges({}, series()),
    manga_genres: [{ genre_id: 1 }, { genre_id: 3 }],
    manga_themes: [],
  };
  const tables: Record<string, { id: number; name: string }[]> = {
    genres: [{ id: 1, name: "Action" }, { id: 2, name: "Horror" }, { id: 3, name: "Comedy" }],
    themes: [],
  };
  const db = {
    from(table: string) {
      let method = "select";
      let payload: unknown;
      const answer = () => {
        const write = `${method} ${table}`;
        if (method !== "select") {
          if (write === refuse) return { data: null, error: { message: "refused" } };
          writes.push(write);
          if (write === "update mangas") Object.assign(row, payload);
          if (write === "upsert themes") {
            (payload as { name: string }[]).forEach(({ name }, i) => tables.themes.push({ id: 10 + i, name }));
          }
          return { data: [{ mal_id: 2 }], error: null };
        }
        return { data: table === "mangas" ? { ...row } : tables[table], error: null };
      };
      const query: Record<string, unknown> = {
        then: (resolve: (value: unknown) => void) => resolve(answer()),
      };
      for (const name of ["select", "eq", "in", "single"]) query[name] = () => query;
      for (const name of ["update", "upsert", "delete"]) {
        query[name] = (value: unknown) => {
          method = name;
          payload = value;
          return query;
        };
      }
      return query;
    },
  };
  return { store: new MetadataStore(db as unknown as SupabaseClient), writes, row };
}

async function main(): Promise<void> {
  console.log("\nFiche → table");
  {
    const stored = metadataChanges({}, series());
    check("les dates perdent leur heure", stored.published_from === "1989-08-25", stored);
    check("une fiche identique ne change rien", Object.keys(metadataChanges(stored, series())).length === 0);
    const changes = metadataChanges(stored, emptied);
    check("🔴 aucune valeur vide, nulle ou à zéro n'efface une valeur en base", Object.keys(changes).length === 0, changes);
    check("un type inconnu de l'application est ignoré", !("type" in metadataChanges(stored, series({ type: "Light Novel" }))));
    const finished = metadataChanges(stored, series({ status: "Finished" }));
    check("le statut entraîne `publishing`, y compris vers faux", finished.status === "Finished" && finished.publishing === false, finished);
    check("🔴 une fiche sans aucun genre ne retire aucun lien", linkChanges([1, 2], []).remove.length === 0);
    const links = linkChanges([1, 3], [1, 2]);
    check("sinon seuls les écarts sont écrits", links.add.join() === "2" && links.remove.join() === "3", links);
  }

  console.log("\nSource");
  {
    const realFetch = globalThis.fetch;
    let calls = 0;
    const answer = (...responses: (() => Response)[]) => {
      calls = 0;
      globalThis.fetch = (async () => responses[Math.min(calls++, responses.length - 1)]()) as typeof fetch;
    };
    const json = (body: unknown, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers });
    const source = new MetadataSource("https://source.invalid", 0, 0);
    const failure = async () => {
      try {
        await source.getSeries(2);
        return null;
      } catch (error) {
        return error as SourceError;
      }
    };
    try {
      answer(json({}, 404));
      check("404 : la série n'existe pas, sans nouvel essai", (await source.getSeries(2)) === null && calls === 1, calls);
      answer(json({}, 503), json({ data: series() }));
      check("une panne passagère est réessayée une fois", (await source.getSeries(2))?.title === "Berserk" && calls === 2, calls);
      answer(json({}, 500));
      check("une panne qui dure lève, sans arrêter le passage", (await failure())?.fatal === false && calls === 2, calls);
      answer(json({}, 429, { "retry-after": "0" }));
      check("🔴 toujours limité après l'attente : le passage s'arrête", (await failure())?.fatal === true && calls === 2, calls);
      answer(json({}, 403));
      check("🔴 adresse bloquée : le passage s'arrête, sans insister", (await failure())?.fatal === true && calls === 1, calls);
      answer(() => new Response("<html>maintenance</html>"));
      check("une page HTML en 200 est une panne", (await failure()) !== null);
      const { genres: _genres, ...partial } = series();
      answer(json({ data: partial }));
      check("🔴 une fiche à laquelle il manque une liste est refusée en entier", (await failure())?.message.includes("genres") === true);
      answer(json({ data: series({ mal_id: 3 }) }));
      check("la fiche d'une autre série est refusée", (await failure()) !== null);
      answer(json({}));
      check("une réponse vide est refusée", (await failure()) !== null);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("\nÉcriture");
  {
    const { store, writes, row } = fakeDatabase();
    const saved = await store.save(2, series({ status: "Finished" }));
    check(
      "🔴 liens ajoutés, puis liens retirés, puis la ligne et sa date",
      writes.join(", ") === "upsert themes, upsert manga_genres, upsert manga_themes, delete manga_genres, update mangas",
      writes
    );
    check("le changement de statut est rapporté", saved.statusChange?.from === "Publishing" && saved.statusChange.to === "Finished", saved);
    check("la date avance", typeof row.last_metadata_update === "string");

    const adult = fakeDatabase();
    const adultSaved = await adult.store.save(2, series({ genres: [ref(1, "Action"), ref(12, "Hentai")] }));
    check("un genre adulte est signalé, jamais ajouté aux filtres du site",
      adultSaved.adult && !adult.writes.includes("upsert genres"), adult.writes);

    for (const refuse of ["upsert manga_genres", "delete manga_genres", "upsert themes"]) {
      const broken = fakeDatabase(refuse);
      const error = await broken.store.save(2, series()).then(() => null, (e: Error) => e);
      check(
        `🔴 « ${refuse} » refusé : erreur visible, date inchangée`,
        error !== null && !broken.writes.includes("update mangas") && !("last_metadata_update" in broken.row),
        broken.writes
      );
    }
  }

  console.log("\nPassage");
  {
    const saved = { statusChange: null, genresAdded: 0, linksRemoved: 0, adult: false };
    const run = async (count: number, get: (id: number) => SeriesMetadata | null) => {
      const checked: number[] = [];
      const result = await runMetadataRefresh(
        { getSeries: async (id) => get(id) },
        {
          listDue: async () => Array.from({ length: count }, (_, i) => i + 1),
          save: async () => saved,
          markChecked: async (id) => void checked.push(id),
        },
        { batchSize: count, budgetMs: 60_000 }
      );
      return { result, checked };
    };
    const fail = (fatal = false): never => {
      throw new SourceError("down", fatal);
    };

    const missing = await run(3, (id) => (id === 2 ? null : series()));
    check("une série inconnue de la source est datée, pour quitter la tête de file", missing.checked.join() === "2" && missing.result.updated === 2, missing);
    const moved = await run(100, () => null);
    check("🔴 404 à tout : panne, aucune série datée", moved.result.processed === 10 && moved.checked.length === 0 && isFailedRun(moved.result), moved);
    const down = await run(100, () => fail());
    check("🔴 source en panne : arrêt après 10 échecs, job en échec", down.result.processed === 10 && isFailedRun(down.result), down.result.processed);
    const blocked = await run(100, () => fail(true));
    check("🔴 accès refusé : arrêt au premier, job en échec", blocked.result.processed === 1 && isFailedRun(blocked.result));
    const one = await run(100, (id) => (id === 50 ? fail() : series()));
    check("une seule fiche fautive ne fait pas échouer le job", one.result.processed === 100 && !isFailedRun(one.result));
    const base: MetadataRunResult = { ...one.result, processed: 100, aborted: null };
    const failed = (n: number) => ({ ...base, failures: Array.from({ length: n }, (_, malId) => ({ malId, message: "x" })) });
    check("20 échecs sur 100 : job en échec, 19 : non", isFailedRun(failed(20)) && !isFailedRun(failed(19)));
  }

  console.log(failures === 0 ? `\n✅ ${passed} assertions, aucune en échec` : `\n❌ ${failures} échec(s) sur ${passed + failures} assertions`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("\n❌ selfcheck-metadata crashed:", error);
  process.exit(1);
});
