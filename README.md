# mantrack-chapters

The **chapters layer** of [Mantrack](https://www.mantrack.app): the scrapers for 7 scan sites,
their orchestrator, the service that writes chapters to the database, and the **GitHub Actions
cron** that refreshes each series every 2, 6 or 24 hours.

This repo is two things at once:

- **a package** (`@mantrack/chapters`) consumed by the ManTrack app (private repo);
- **a standalone scheduled job**, which runs here and writes straight to Supabase.

A second scheduled job keeps the **series metadata** (titles, status, score, genres…) up to date.

> ⚠️ **Two distinct layers, don't conflate them.** Chapters come from the scrapers
> (`src/scrapers`); metadata comes from MyAnimeList through the Tenrai API (`src/metadata`). The
> package only exports the chapters layer.

## Why this repo is separate (and public)

The chapters cron alone burns about **3,200 Actions minutes per month** (100 runs measured from
2026-12-22 to 2026-12-24: 202 minutes over 46 hours). A **private** repo only gets 2,000 free
minutes/month, and going over **blocks every workflow in the repo**. Minutes are unlimited on
**public** repos only.

Hence the split: the application (UI, admin back-office, business logic) stays **private**, and
only this scraping layer — which holds nothing confidential — lives here, in the open, where the
cron can run without a quota.

No secrets are committed: the Supabase keys live in this repo's *GitHub Secrets*.

## What's inside

```
src/
├── index.ts                  package entry point (what the app imports)
├── types.ts                  Provider, Chapter, ChapterWithProvider, ScrapedChapter…
├── chapterService.ts         reads/writes chapters in the database
├── lib/
│   ├── supabase.ts           anon client (public data)
│   ├── supabaseAdmin.ts      service-role client — SERVER ONLY
│   ├── simpleCache.ts        in-memory TTL cache
│   ├── http.ts               shared request timeout — every outgoing call must be bounded
│   ├── scraperStats.ts       per-provider timings, collected by the cron only
│   ├── semaphore.ts          per-source concurrency limit
│   ├── refreshTiers.ts       adaptive cadence — how often a series is re-scraped
│   ├── endedSeries.ts        ended series still missing their last chapters
│   ├── chapterDelta.ts       which chapters actually need writing
│   ├── seriesIdentity.ts     same title, other series: author and original title
│   ├── staleChapters.ts      numbers a source has corrected, removed on proof only
│   ├── appWebhook.ts         tells the app which series gained chapters
│   └── runSummary.ts         the run report written to $GITHUB_STEP_SUMMARY
├── scrapers/
│   ├── types.ts              the `MangaScraper` interface — a provider's contract
│   ├── scraperManager.ts     orchestrator: selection, parallelism, enable/disable
│   ├── asuraComicScraper.ts  finds a series in Asura's full list, not through its search
│   ├── mangadexScraper.ts
│   ├── mangaParkScraper.ts
│   ├── mangaPillScraper.ts
│   ├── weebCentralScraper.ts
│   ├── mangaKatanaScraper.ts
│   └── wpComicScraper.ts     generic WordPress scraper — one entry per site, no new code
├── metadata/
│   ├── source.ts             the only file that knows the provider (Tenrai)
│   ├── mapping.ts            series sheet → `mangas` columns, pure functions
│   ├── store.ts              the queue and the writes
│   └── run.ts                one run: stop conditions, report
└── cron/
    ├── update-chapters.ts    the chapters job (workflow entry point)
    └── refresh-metadata.ts   the metadata job (workflow entry point)
```

> Code comments are in **French**, matching the rest of the ManTrack codebase. Everything
> user-facing here — README, commit messages — is in **English**.

## Running it locally

```bash
npm install
npm run cron:update-chapters   # runs the real job — writes to the database
npm run cron:refresh-metadata  # same, for series metadata
npm run typecheck
npm run selfcheck              # cron logic, no network, no database
```

`selfcheck` pins down the decisions you cannot read back from a production log — is that
source really tripped, does queueing count as scraping, is "found nowhere" a failure. Every one
of those answers has been wrong in production at some point; each is now a named assertion in
[`scripts/selfcheck.ts`](scripts/selfcheck.ts), with the reasoning in the test's own label. It
runs on every push alongside the typecheck.

## Schedule — why it fires every 30 minutes

A cron-job.org job starts the workflow (`workflow_dispatch`) every 30 minutes. The workflow's own
`schedule` (`7 * * * *`) is only a fallback, and GitHub really fires it every 5 to 8 hours.

30 minutes is **not** the refresh rate. The script only touches series that are due (2h at the
earliest, see below), so a surplus trigger finds little or nothing and exits in under a minute. The
frequency keeps each series close to its interval, it does not scrape more.

Measured on 2026-08-30, over the first 8 runs with `0 */2 * * *`: **not one run started on the
hour** (:28, :17, :50, :05, :39, :37) and the real gaps ranged from **1.98h to 6.57h**. The
`schedule` event is best-effort — deprioritised under load, and triggers are silently dropped,
especially at `:00`, the busiest minute of all. Hence the outside trigger.

It also fixes a subtler problem: the 2h window is measured from the **end** of the previous
update. With runs of ~11 minutes at the time, a perfectly punctual 2-hourly trigger found the tail
of the catalogue at 1h49 and did nothing. Runs are shorter now: 0.9 min median, 9.8 min at most over
the same 100 runs.

⚠️ The workflow-level `concurrency` guard is **not optional** with this cadence: two runs must
never scrape at the same time (upstream sources hit twice, concurrent writes on the same series).

## Refresh cadence — not every series deserves the same

Series are bucketed by the date of their **last seen chapter**, and each bucket has its own
interval (`CRON_TIERS`, `ageInDays:intervalInHours`, catch-all `*` required last):

| Tier | Last chapter | Re-scraped every |
|---|---|---|
| active | ≤ 9 days | 2h |
| slow | ≤ 30 days | 6h |
| dormant | older | 24h |

The catalogue is overwhelmingly dormant, so this is the biggest lever on a run's duration —
and it costs no freshness where freshness matters. Three deliberate choices:

- **the slowest tier is capped at 24h**, not a week. A dormant series that resumes must be
  picked up the same day;
- **the fastest tier reaches to 9 days, not 7.** At exactly 7, a weekly series sits on the
  boundary and the slightest late release drops it to the slow tier — right before its next
  chapter. The two days of slack absorb that;
- **the tier resets on its own** — `last_chapter_at` is the newest chapter we've *seen*, so a
  new chapter drops the series straight back into `active`.

**Ended series.** A "Finished" or "Discontinued" series is no longer scraped, with one exception: it
ended less than 180 days ago and no source has reached MyAnimeList's chapter count. It is then scraped
at the slowest tier (`src/lib/endedSeries.ts`). The 180 days guarantee an exit when a source numbers
its chapters differently.

This needs one RPC in Supabase, `get_chapters_manga_activity()`, returning
`(manga_id bigint, last_chapter_at timestamptz)` — the newest `chapters.created_at` per series,
ordered by `manga_id`. Its definition is not kept in this repo; it lives with the app's other
migrations. **Deploy order doesn't matter.** Until that function exists the cron logs a warning, falls back
to `get_chapters_unique_manga_ids`, and every series lands in the *fastest* tier — which is
exactly the old uniform 2h behaviour. Nothing breaks while the SQL is pending.

## Writing chapters — delta, not a full rewrite

`saveChapters` used to re-upsert a series' **entire** history, for every source, every 2h:
roughly 150 rows × 6 sources × 12 runs a day, plus as many `update_chapters_updated_at` trigger
firings, to store zero or one new chapter. It now reads what is already stored (paginated) and
writes a row only when there is a reason to.

Two reasons, and they do **not** cover the same ground:

1. **The stored `link` differs from the one the source shows.** Compared row by row, at any
   depth. This is what repairs a link revised on an *old* chapter — number 7 of a hundred.
2. **The chapter is among the `CHAPTER_REFRESH_WINDOW` most recent ones the source shows.**
   That window now exists for `release_date` alone.

> 🔴 **The window could never have covered case 1, at any setting.** It is *positional* — the N
> newest chapters — so it is blind by construction to everything that scrolls out of the top,
> permanently. Widening it to 20, to 50, only moves the blind spot; covering the whole history
> means an infinite window, which is the full rewrite we just removed. Comparing the link is not
> a tuning of the window, it is the other half of the problem.

> 🔴 **`release_date` is deliberately NOT compared, and must not be.** When a source shows a
> relative date ("2 days ago"), parsing resolves it against `Date.now()` — see
> `wpComicScraper.parseDate`, and the same pattern in MangaKatana, MangaPark and Asura. The
> value therefore changes on *every* run. Comparing it would mark those rows as modified
> forever and bring back the full upsert, worse than before. A `selfcheck` assertion pins this
> down; a mutation of the comparison fails it immediately.

The trade is one-sided in the write direction: the window used to rewrite 5 rows per source per
run unconditionally — 30 per series, with as many trigger firings, to store nothing. That is now
**zero** when nothing changed. What it costs is bytes on a `SELECT` that was already being
issued: same rows, same index, `link` in addition to the number.

> ⚠️ **The "Chapters written" figure in the report will collapse**, from thousands to a
> handful. It was counting rewrites, not new chapters. The number was never meaningful before;
> it is now.

> ⚠️ **The one thing to watch after deploying.** A `🔗 N chapter(s) rewritten because the source
> changed their link` line that keeps coming back, run after run, on the *same* series does not
> mean the source is fixing its links — it means the source emits **unstable URLs** (a varying
> parameter, a token, a reordered query string), and the comparison will never converge. That is
> the single failure mode of comparing links, and this is how it shows up.

### One row per chapter number

The unique key is (source, series, number), and Postgres rejects a **whole batch** that holds the
same key twice (error `21000`): the source then loses every chapter of that series. It happens when
a source lists "Prologue 1" and "Chapter 1", or restarts numbering each season. The list is now
reduced to one entry per number (`dedupeChapters`), compared as the column stores it, rounded to
2 decimals (MangaDex lists both 51.025 and 51.03 for one series):

1. **the link already stored**, if the source still shows it — otherwise the row would look
   "revised" and be rewritten on every run;
2. otherwise **the last one listed**. Weeb Central lists newest first, so a later addition at the top
   doesn't change the pick.

> 🔴 **Weeb Central seasons that restart numbering are dropped whole** (`dropRestartedSeasons`). After
> an 80-chapter season 1, "S2 - Chapter 81" is really about chapter 161: storing it as 81 would open
> the wrong chapter. As soon as a season's numbers overlap the previous ones, it and every later
> season are ignored. Seasons that *continue* the numbering are kept. A missing link beats a wrong one.
> Likewise, "Prologue 1" never takes the place of "Chapter 1": on a clash, the series' most common
> label wins (`preferMainLabel`).

### Removing numbers a source has corrected

Rows used to be added and updated, never removed. When a source fixed its numbering, the old numbers
stayed forever: Asura listed Reality Quest up to 240, went back to 235, and the database kept 240. The
app only notifies above the last number it announced, so readers would have heard nothing until 241.

A missing number proves nothing by itself: some sources drop dozens of good chapters. On 2026-12-24
Asura listed 65 of the 223 chapters stored for one series. So a number is removed only when **all** of
these hold:

- **There is proof.** Either the stored link is now listed under *another* number (MangaDex and Weeb
  Central links don't depend on the number), or the source proves its list is complete. Only Asura does:
  its page announces a `totalChapters`, which must match the list, and the link must belong to that series.
- **It has been missing for 48h** of successful reads. A chapter pulled then put back must not notify
  readers twice.
- **It stays small**: 20 numbers and 10% of the source's chapters per series (3 are always allowed), and
  100 per run (repository variable `CRON_MAX_RETIRED`, `0` turns removal off). Past a limit, nothing is removed.

When the last number goes down, `series_notify_state` is lowered to the last real chapter, ignoring
chapters found during the same pass so that they still notify. Reading progress is never touched.

The report lists what was removed under **Numbers removed**, and what looks wrong but lacks proof under
**Numbers to check**. MangaKatana and Rokari Comics links carry the number, so they normally appear in the second list only. Only the cron
removes anything: in the app, the feature is off.

If anything looks off, `CHAPTER_DELTA_UPSERT=0` restores the previous behaviour without a
deploy. A failed read also falls back to a full upsert on its own — when in doubt the code
writes too much, never too little.

## Reading a run

Each run publishes a report to the job summary — no need to unfold a single log line:

- how many series were **actually processed** (the denominator you need before sizing anything);
- the **per-series** distribution (a low median with a high p95 means a long tail, not a uniform
  cost);
- a **per-provider** table sorted by total time, naming the source that paces the run — since a
  series costs as much as its slowest provider, they all run in parallel;
- **how much of the pool went into scraping**, and how much went into *queueing on source
  limits*. The two are kept apart on purpose: the occupancy rate counts scraping time only, so
  waiting for a source slot can never inflate it. If the queueing share climbs, it's
  `CRON_SOURCE_CONCURRENCY` — not `CRON_CONCURRENCY` — that is pacing the run.

`Database save failures` counts the sources whose chapters were found but refused by the database,
listed by series further down. Such a series is **not** a success: its `last_chapters_update` stays
put, so the next run retries it. What its other sources saved is kept, counted and notified.

`Errors` is now trustworthy: since the **error contract** landed (`src/scrapers/types.ts`), a
scraper returns `[]` only for "not found here" and lets network, HTTP, timeout and parsing
failures propagate. A breakage no longer hides behind an empty result.

> ⚠️ `Empty` still deserves a look. A scraper whose selector stopped matching returns a
> perfectly legitimate-looking `[]` — no exception, nothing to catch. Only the *rate*, across the
> whole catalogue, gives it away. A column jumping for one source is the signal to go and look.

This exists because two rounds of optimisation (2026-08-30) failed to move a run's duration
(632s → 639s) — nobody knew where the 11 minutes of that time went.

## Telling the app a run produced something

At the very end of a run, this repo POSTs to `APP_WEBHOOK_URL` so the app can push a notification
to the readers who follow those series:

```
POST ${APP_WEBHOOK_URL}
Authorization: Bearer ${APP_WEBHOOK_SECRET}
Content-Type: application/json

{ "manga_ids": [1234, 5678] }
```

`manga_ids` holds the `mal_id` of every series that gained **at least one genuinely new chapter**
during this run, all providers combined — deduplicated and sorted. Batched at **500 ids per
request**, one POST per batch.

> 🔴 **"New" is not "written".** The refresh window rewrites the 5 most recent chapters of every
> source on every run to keep `release_date` fresh, so a series where nothing happened still
> writes ~5 rows. Keying the notification off rows written would post the whole processed
> catalogue every 30 minutes and make the app recompute an empty diff for each series — exactly
> what this id list exists to avoid. The criterion is `ChapterSelection.inserted`: a chapter
> number this source had never reported for this series.

> 🔴 **That list is the entire payload, and that is deliberate.** No titles, no chapter numbers,
> and above all nothing about any user. This repo is public: it must not know who reads what. The
> app owns the database, so it recomputes the diff and decides on its own who gets a push. Any
> temptation to enrich this body is a product-data leak into a repo anyone can read.

The call is the **last** thing a run does — after timestamps are flushed and after the report is
published — so a slow or unreachable app can never put at risk the work that actually matters. It
is a convenience, never a success condition:

- **10s timeout**, same rule as every other outgoing request here (`src/lib/http.ts`): nothing this
  repo sends may hang. Here the risk isn't a stalled worker but the whole job hanging until
  `timeout-minutes: 60`, long after all the useful work was done.
- **A failure never fails the job.** It raises a `::warning::` annotation and stops there. The job
  still fails on one condition only: the run had work to do and nothing at all succeeded.
- A batch that fails does not cancel the others; the report says how many ids actually landed.
- When newness **can't** be determined (the pre-read failed, or `CHAPTER_DELTA_UPSERT=0`), every
  chapter counts as new. Deliberately: a spurious id costs the app one empty diff, whereas a
  missed one is a notification lost for good — next run the chapter is stored, so it is never
  "new" again.
- Error reasons never carry the URL — the logs of this repo are public.

The run summary carries a line either way: how many ids were sent, or why the call was skipped.

## When something breaks

A report nobody opens alerts nobody. Two mechanisms, deliberately unequal:

- **`::warning::` annotations**, shown at the top of the run without opening the logs. Raised when
  a source crosses a threshold over at least 50 attempts: **>80% errors**, or **>98% empties** —
  the signature of a silent breakage, unless every series the source already covers still answers. Also raised when **more than half of the series a source already
  covers** (at least 20) come back empty: a raw empty rate can't tell MangaKatana broken at 95% from
  Rokari Comics healthy at 96% with its small catalogue. Also raised when the circuit breaker opens, and as soon as
  the database refuses to store chapters.
- **The job fails (red, notification)** in exactly one case: the run had work to do and **not a
  single series** could be updated, with no chapter written either. Nothing else. The workflow fires 48 times a day; an alert that
  cries over a partial degradation gets muted within a week, and then you're back to discovering a
  dead source weeks later.

The **circuit breaker** sits alongside: after `CRON_BREAKER_THRESHOLD` consecutive errors on one
source (any success resets the count), it is skipped for the rest of the run — a dead source would
otherwise cost a full `SCRAPER_TIMEOUT_MS` on every remaining series. It resets on the next run,
and the report names it. A rate-limiting source can get dropped for a run: that's the accepted
trade.

⚠️ A series is a **success** only if at least one source answered *without throwing*. "Found in no
provider" stays a success — the series is legitimately absent, and failing it would re-scrape it
forever. "Every source threw" is a failure: no timestamp advanced, retried next run.

## Series metadata

[`refresh-metadata.yml`](.github/workflows/refresh-metadata.yml) updates the `mangas` table and its
genre and theme links from [Tenrai](https://tenrai.org), which serves MyAnimeList's catalogue in
Jikan's format (Jikan shut down on 2026-10-01). No key needed.

**When.** It starts after each chapters run. No `schedule`: over 100 "hourly" triggers measured here,
GitHub started one every 8 hours or so. A run handles up to 1200 series, one request at a time, half a
second apart: 11 minutes measured. Nothing starts after 25 minutes.

**Order.** Series without genres, then series with chapters, then the oldest. A series is due again
after 7 days if it has chapters and is still running, after 30 days otherwise.

**What it never does.**

- An empty, null or zero value never replaces a stored one. An answer with no genres removes no link.
- An incomplete answer is refused whole, and that series is retried on the next run.
- A series unknown to the source keeps its data and is checked again when next due.
- Adult genres are never added: the app has no such filter. The report lists the series instead.

**When it fails.** The job goes red after 10 failures or 10 unknown series in a row, as soon as the API
refuses us (403, or 429 twice), or when at least 10 series and 20% of the batch failed.

A series that becomes "Finished" or "Discontinued" stays in the chapters cron for a while if chapters are
missing: see *Refresh cadence*.

## MangaKatana — it is rate limited, twice

Past roughly one search every 3s per address, MangaKatana answers **200 with an empty body**. The cron
used to send several per second, so ~95% of series came back empty, from at least 2026-09-28 (older
logs have expired) to 2026-12-22, and read as "not found here".

A second limit covers **every request**: about 90 per 120s window per address. Past it, everything
comes back blank until the window ends, series pages included. Cron logs show it plainly: successes stop
around the 90th request, then resume every ~121s. Four rules now:

- **a series already stored skips the search**: its page address is derived from a stored chapter link
  (`fetchKnownLinks`). That covers most of the tracked series;
- **searches are spaced** by `MANGAKATANA_SEARCH_INTERVAL_MS` (4s by default), across all series;
- **all requests are spaced** by `MANGAKATANA_REQUEST_INTERVAL_MS` (1.6s by default, 75 per window), pages
  included. MangaKatana therefore sets the pace of large runs: an estimated 7 minutes for 190 series;
- **a blank page is an error, not an empty result**, so it shows up in `Errors` and the circuit breaker
  stops insisting.

If pages come back blank again, slow down; don't try to get around it.

**Same title, other series.** A title is not enough: "Bastard" used to pick up "Bastard!!", another
author's series. A page is now dropped when **both** its authors and its original title differ from
MyAnimeList's (`isOtherSeries`); one difference alone proves nothing, and missing data keeps the page.
The check also applies to a page already followed, whose address comes from a stored chapter. On
2026-12-24 it dropped 69 of the 1576 pages followed. It can't tell a spin-off by the same author.
Once a page is dropped, its replacement must carry the exact title, not just a similar one.

**Chapter numbers.** The number written after "Chapter" wins, then the one in the link. No other number
in the label counts: "Vol.23 Bonus Story" (`/c189.6`) used to be read as 23 and to replace the real
chapter 23, and "Halloween 2018 Extra" as 2018, which silenced the series.

## Adding a WordPress site — config only, no new file

The long tail of manhwa is translated by small groups who each run their own
WordPress. [`wpComicScraper.ts`](src/scrapers/wpComicScraper.ts) covers them all from a single
implementation: **a site is a config entry**, not a file.

```ts
export const rokariComicsScraper = new WpComicScraper({
  name: "Rokari Comics",              // must match the ScraperConfig name exactly
  baseUrl: "https://rokaricomics.com",
  restPostType: undefined,            // set it when /wp-json/wp/v2/<type> answers
  searchPath: "/?s={q}&post_type=wp-manga",
  seriesPathPrefixes: ["/manga/"],
});
```

Chapters are extracted by **three strategies tried in order**, so a new site usually needs no
code at all:

1. **JSON-LD** (`@type: "Chapter"`) — the most stable *and* the most complete. On one theme
   measured, the DOM rendered only the last 8 chapters where the JSON-LD listed all 24, ISO
   dates included.
2. **Themesia markup** (`.eph-num`, `.chapternum`, `.chapterdate`) — Rokari and most Asura forks.
3. **Any link that looks like a chapter** — no date, but it survives a theme change.

> ⚠️ **This is not a Madara scraper**, despite what these sites look like. They share
> `wp-content` and `admin-ajax.php` because they are WordPress, nothing more: `admin-ajax.php`
> `action=manga_get_chapters` answers **400**. Themes differ, and so does the markup — hence the
> strategies rather than one fixed set of selectors.

> ⚠️ **The match threshold is 0.7 here, against 0.4 elsewhere.** Some of these themes don't
> filter server-side at all — one measured theme returned the same 39 series for *any* query,
> and the one you wanted was not even among them. With a low threshold the first series in the
> list would pass for a match and you'd write **another series' chapters**. Prefer
> `restPostType` whenever the site's REST API answers: it is a real server-side search.

### The one SQL step

`chapterService.fetchOrCreateProvider` creates the `providers` row on its own — but its
`INSERT` only sets `name` and `base_url`. `type` and `enabled` fall back to the table's
defaults, which gives you two ways to lose:

- **`type` NOT NULL with no default** → the insert fails, and the series update fails with it.
  Loud, so you'll see it.
- **`enabled` defaulting to `false` or NULL** → **silent**, and much worse. Chapters are written
  (`saveChapters` doesn't filter), but every read filters `provider.enabled = true`, so nothing
  shows up in the app — and on the next run `syncWithDatabase` reads `enabled = false` and turns
  the scraper off. A provider that scraped once, wrote into the void, then switched itself off.

Auto-creation can't know the `type` either — it only ever receives a name and a URL. So insert
the row explicitly, **before the first run that scrapes the site**:

```sql
insert into providers (name, base_url, type, enabled)
select 'Rokari Comics', 'https://rokaricomics.com', 'manhwa', true
where not exists (select 1 from providers where name = 'Rokari Comics');
```

No `ON CONFLICT`, deliberately: that would require a UNIQUE index on `name`, and uniqueness here
is a convention of the code (`.eq("name", …).single()`), not necessarily of the schema. If a run
got there first, the row exists untyped — catch it up with
`update providers set type = 'manhwa', enabled = true where name = 'Rokari Comics';`.

Two things a new site will need from the caller: the series title often differs per site
(*Aching* / *Heart-Aching* / *Lingering Pain* — same series), so `titleSynonyms` does the real
work; and the slug is not derivable from the title, so always go through the site's search.

## Adding or removing a provider

For a site that needs its own logic (an API, a JS-rendered page, a bespoke theme), everything
happens **here**, in a single commit:

1. Create `src/scrapers/myScraper.ts` implementing `MangaScraper` (`src/scrapers/types.ts`).
2. Register it in `src/scrapers/scraperManager.ts` (import + config entry).
3. Export it from `src/scrapers/index.ts` and, if the app needs it directly, `src/index.ts`.
4. Run `npm run typecheck`, then commit to `main`.

**On the cron side: it's live on the next run**, nothing else to do.

**On the app side**, the app pins a commit of this repo in its `package-lock.json`. Chapters
scraped by a new provider already show up in the app without any change (it reads them from the
database). But for the app to *know* the scraper — to list it under `/admin/providers`, and to
use it in its own on-demand scraping — run over there:

```bash
npm update @mantrack/chapters && git commit -am "⬆️ deps: new provider" && git push
```

The next Vercel deploy picks it up.

### The `type` field decides whether a provider is ever called

`type` is not a label. `orderScrapersForType` **drops** sources whose type doesn't match the
series — it doesn't merely rank them last:

- `'multiple'` → tried on every series, and moved to the **front** of the queue (`unshift`).
- `'manga'` / `'manhwa'` → tried **only** on series of that type. `manhua` normalises to `manhwa`.

So a source declared `'manga'` is *invisible* to every manhwa in the catalogue. That was MangaDex's
situation until it moved to `'multiple'`: an API whose catalogue spans all three, gated to one.
When in doubt, `'multiple'` is the safe value — the cost of a wrong `'multiple'` is wasted scraping
time on some series, while the cost of a wrong `'manga'` is a source that silently never runs.

The same word lives in **two** places, and they are independent:

| Where | Read by | Effect |
|---|---|---|
| `scraperManager.initializeScrapers()` | the cron | **decides what gets scraped** |
| `providers.type` (DB column) | `getProviders()` → `/api/providers` | **display only**, on the app's About page |

`syncWithDatabase` only ever reads `enabled` back from the database — never `type`. Changing the
column changes nothing about scraping, and changing the code changes nothing about the page. Change
one and the other goes quietly stale, so change both:

```sql
update providers set type = 'multiple'
 where name = 'MangaDex' and type is distinct from 'multiple';
```

## Pinned versions

`cheerio`, `got-scraping` and `@supabase/supabase-js` are pinned to **exact** versions, on
purpose: the cron must scrape with exactly the same libraries as production. `cheerio@1.2.0`,
for one, already breaks compilation (its `Cheerio` type became generic). Bump them here first,
then propagate to the app.

## How the app consumes this package

The package ships as **TypeScript source**, with no build step: the cron runs it through `tsx`,
and the app compiles it through `transpilePackages` — so the exact same SWC pipeline as before
the extraction. That's also what preserves the dynamic `import()` of `got-scraping` (ESM-only),
which a CommonJS build would turn into a `require()` and break at runtime.

```ts
import { chapterService, scraperManager, type ChapterWithProvider } from "@mantrack/chapters";
```

> The app declares this repo with a **`git+https://`** URL. npm still writes `git+ssh://` into the
> app's lockfile. That is expected and needs no fix: this repo is public, so npm falls back to HTTPS
> and the install works without an SSH key.
