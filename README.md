<div align="center">

# 🔭 JobScanr

**A personal radar that watches 3,600+ tech companies across Europe and emails you the moment an internship, junior, or graduate software engineering role appears.**

![python](https://img.shields.io/badge/python-3.12-blue)
![platforms](https://img.shields.io/badge/ATS-Greenhouse%20%C2%B7%20Ashby%20%C2%B7%20Lever%20%C2%B7%20Workday%20%C2%B7%20SmartRecruiters%20%C2%B7%20Teamtailor-purple)
![cost](https://img.shields.io/badge/cost-%240%2Fmonth-success)

</div>

---

## What it does

Once a day, a GitHub Actions cron wakes up and:

```
        06:00 UTC
            │
            ▼
┌───────────────────────┐      ┌──────────────────────────┐
│ 1 · SCRAPE            │      │ 2 · ENRICH               │
│ 3,600+ career boards  │ ───► │ listings without         │
│ across 7 ATS platforms│      │ descriptions get fetched │
└───────────────────────┘      │ individually             │
                               └────────────┬─────────────┘
                                            ▼
┌───────────────────────┐      ┌──────────────────────────┐
│ 4 · EMAIL DIGEST      │      │ 3 · FILTER               │
│ HTML table, every row │ ◄─── │ early-career SWE only    │
│ links to the real     │      │ + country-restriction    │
│ application page      │      │ detection + exp. gates   │
└───────────────────────┘      └──────────────────────────┘
```

You get **one email per day, maximum**, personalized to your saved preferences. Workday boards are scanned on their own every 6 hours (`workday.yml`, so a slow or Cloudflare-challenged Workday never delays the digest); their matches are stored and go out in the next 06:00 digest.

Matches also land in a **web portal** (`web/`, SvelteKit + Supabase Auth): an **Inbox** with *Inbox / Applied / Not interested / Closed* tabs, and **Settings** for search preferences, your CV, candidate details, saved answers and EEO answers. JobScanr never submits an application for you: you apply on the employer's site and mark it Applied. Allowlisted pilot users can also have a Greenhouse, Lever or Ashby form filled in a remote browser they watch, then click Submit themselves (spike, #129).

---

## The filter

Only postings that survive *all* of these reach your inbox:

| Gate | Rule |
|------|------|
| 🎯 **Role family** | title contains *software engineer / developer* flavors |
| 🎓 **Career level** | title carries *intern / internship / junior / graduate / new grad / entry level / associate / trainee / apprentice* |
| 🚫 **Excluded families** | frontend, mobile, security, data science, DevOps, QA… |
| 🚫 **Seniority** | senior, staff, principal, lead, manager, director, head of, VP, architect |
| ⏳ **Experience** | any `5+ years` style requirement anywhere in the posting |
| 🌍 **Geography** | remote/Europe or one of the listed hub cities and countries |
| 🛂 **Country restrictions** | *"must be based in the United States"* → rejected; *"right to work in the UK"* → fine |

The defaults live in [`profile.json`](profile.json) (a missing or broken file stops the run; override the path with `PROFILE_PATH` or `--profile`). Each portal user's Settings are layered over those defaults. Start noisy, tune from real digests.

## Coverage

| Platform | Companies | Notes |
|----------|----------:|-------|
| Workday | 1,634 | the CXS API: POST-only, `limit` capped at exactly 20, Cloudflare challenges per pod; scanned every 6 h by `workday.yml` |
| Greenhouse | 906 | clean public API |
| Ashby | 715 | unauthenticated GraphQL, reverse-engineered from their SPA bundle |
| Lever | 323 | simplest API of the lot |
| SmartRecruiters | 25 | public REST API (`/v1/companies/{id}/postings`) with on-demand description enrichment |
| Teamtailor | 12 | public unauthenticated JSON Feed v1.1 (`/jobs.json`) with multi-city location parsing |
| Google | 1 | custom HTML scraper |

**~50,000+ live postings scanned per run.** Companies are onboarded probe-first — nothing enters the list until its feed is verified alive. Dead feeds (companies migrate ATS constantly) are dropped or re-discovered automatically.

---

## Setup

**Prerequisites:** Python 3.12 (Node 22 for the web portal), two free [Supabase](https://supabase.com) projects (production + staging), an SMTP account (Gmail App Password works), a GitHub repo.

```bash
git clone https://github.com/ghimpumihai/JobScanr && cd JobScanr
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
cp .env.example .env          # fill in DATABASE_URL + SMTP values
```

```bash
cd web && npm ci && npm run dev   # optional: the portal on :5173, reading the same root .env
```

```bash
python -m scripts.apply_schema
python -m seed.seed
python -m jobs.scrape_and_notify --dry-run
```

**Deploy:** create the `production` and `sync-db` GitHub environments and add `DATABASE_URL`, `SMTP_*`, `DIGEST_EMAIL`, and optional `GROQ_API_KEY` (free, no credit card needed via [console.groq.com/keys](https://console.groq.com/keys); used for AI-assisted link repair and drafted answers) as secrets. The remote-fill spike also needs the `SUPABASE_SERVICE_ROLE_KEY` secret and the `REMOTE_APPLY_USER_IDS` variable. Merge to `main` → the schedules take over. See [`.env.example`](.env.example) for every variable.

**Web app:** host `web/` as one long-running Node server (`npm run build`, then `npm run start`). Free options: Render ([`docs/deploy_render.md`](docs/deploy_render.md), sleeps when idle), or an always-on Oracle Cloud server with a DuckDNS name and Caddy for HTTPS ([`docs/deploy_oracle.md`](docs/deploy_oracle.md)).

### Environment isolation

| | production | staging | sync-db | sync-companies |
|--|-----------|---------|---------|----------------|
| trigger | cron (06:00 UTC digest, Workday every 6 h) + dispatches from `main` | you, locally | push / merge to `main` | push / merge to `main` (after sync-db) |
| scope | live scrape & daily email digest | safe offline testing | database schema migration | company catalog DB sync |
| CLI flag | *(default)* | `--staging` | `python -m scripts.apply_schema` | `python -m seed.seed` |
| env file | `.env` | `.env.stage` | `.env` | `.env` |
| inbox | `DIGEST_EMAIL` | `DIGEST_EMAIL_TEST` | N/A | N/A |

Experiments can never pollute production state or spam the real reader. GitHub Actions also cleanly isolates **`sync-db`** schema migrations and **`sync-companies`** deployments (company catalog changes) from **`production`** deployments (daily scraping and email delivery).

```bash
# Example staging runs:
python -m seed.seed --staging
python -m jobs.scrape_and_notify --staging --dry-run
python -m scripts.test_email --staging --limit 3
```

---

## Self-Healing ATS Links & Automated Triage

When career URLs break (e.g. companies migrate ATS, rename boards, or shut down):
1. **Deterministic Probing**: Checks redirects, known aliases, and Workday clusters.
2. **AI Discovery & Web Search (`ai_fixer.py`)**: For unrecoverable feeds, searches DuckDuckGo across supported ATS domains (`greenhouse`, `ashby`, `lever`, `workday`, `smartrecruiters`, `teamtailor`) and uses Groq AI (GPT-OSS 120B, falling back to Qwen) to analyze candidate boards.
3. **Live Verification Gate**: Candidate links must pass live ATS API validation (`verify_ats`) before acceptance.
4. **Automated Pruning**: Companies confirmed to have migrated to unsupported platforms (Personio, BambooHR, Taleo, etc.) or defunct boards are queued for removal.
5. **Strict PR Isolation**:
   - The fixer commits changes **only to `seed/companies.json`** inside an automated Pull Request (`bot/fix-links-...`).
   - The production database is **never touched** by the bot or PR branches.
   - Once the PR is merged into `main`, GitHub Actions runs `python -m seed.seed` (the `sync-companies` job, `sync-db` environment) to update the database and cleanly cascade-delete pruned companies.

---

## The toolbox

```
scripts/
  apply_schema.py              apply idempotent database schema (db/schema.sql)
  validate_seed_schema.py      offline schema check of seed/companies.json (CI gate)
  scan_and_fix_links.py        self-healing repair pipeline (deterministic + AI triage)
  ai_fixer.py                  DuckDuckGo web search + Groq LLM discovery & verification
  validate_companies.py        health-check every board (exit 1 if >5% dead)
  search_and_seed_companies.py find, verify and add companies on supported ATS platforms
  harvest_companies.py         harvest candidate companies from open job boards and datasets
  discover_workday.py          find Workday coordinates via robots.txt
  expansion_batch.py           probe candidate companies at scale
  discover_ats.py              fingerprint a company's current ATS from its careers page
  probe_candidates.py          recover renamed/migrated boards by alias probing
  test_email.py                digest previews from rows already in the DB (never mutates it)
  migrate_to_multiuser.py      one-off: turn profile.json into database user 1
  remote_apply_kill.py         kill switch: close every remote-fill browser session
  spike_postings.py            pick sample postings for the remote-fill spike
jobs/apply/fill_plan.py        build remote-fill plans and drafted answers (own digest.yml step)
```

Adding a company: guess its identifiers → probe → verify → seed. Adding a Workday company whose careers URL you know takes one command.

---

## CLI Command & Flag Reference

### `python -m scripts.scan_and_fix_links`
Scans scrape failures, discovers & verifies working ATS replacements, triages unrecoverables with AI, and updates `seed/companies.json`.

| Flag | Default | Description |
|------|---------|-------------|
| `--log-file <path>` | `None` | Path to scrape log output (e.g. `scrape.log`). |
| `--failures-file <path>` | `None` | Path to structured failures JSON (e.g. `failures.json`). |
| `--companies-file <path>` | `seed/companies.json` | Path to company seed JSON file. |
| `--report-file <path>` | `fix_report.md` | Path to write the Markdown triage & repair summary report. |
| `--manual-review-file <path>` | `manual_review.md` | Path to write the Markdown report containing links that need manual review. |
| `--dry-run` | `False` | Discover, verify, and triage fixes without modifying `seed/companies.json` or database. |
| `--ai` | Auto (`True` if `GROQ_API_KEY` set) | Explicitly enable AI search & triage for unrecoverable links. |
| `--no-ai` | `False` | Disable AI search & triage, only running deterministic heuristics. |
| `--prune` | `True` | Remove companies verified to have no supported ATS from `seed/companies.json`. |
| `--no-prune` | `False` | Keep unsupported/dead companies in `seed/companies.json`. |
| `--max-remove-pct <float>` | `0.15` (15%) | Safety circuit breaker: aborts pruning if removal count exceeds this fraction of total companies. |
| `--sync-db` | `False` | Directly synchronize `seed/companies.json` and delete pruned rows from the database. |

### `python -m jobs.scrape_and_notify`
Daily scraping, profile matching, database persistence, and email digest pipeline.

| Flag | Default | Description |
|------|---------|-------------|
| `--dry-run` | `False` | Fetch and match jobs without writing to database or sending emails. |
| `--staging` | `False` | Run against the staging database and environment (`.env.stage`). |
| `--failures-file <path>` | `None` | Path to write structured failure details JSON for downstream self-healing. |
| `--profile <path>` | `None` | Match against this profile JSON only, instead of the database users. |
| `--platforms <list>` | `None` | Comma-separated: scrape only these platforms (e.g. `workday`). |
| `--skip-platforms <list>` | `None` | Comma-separated: don't scrape these platforms. |
| `--no-email` | `False` | Store jobs and matches but send no digest (the next digest run sends them). |

### `python -m seed.seed`
Seeds `companies` table from `seed/companies.json` and prunes obsolete rows.

| Flag | Default | Description |
|------|---------|-------------|
| `--staging` | `False` | Sync companies to the staging database (`.env.stage`). |

### `python -m scripts.test_email`
Preview digest emails without modifying the database.

| Flag | Default | Description |
|------|---------|-------------|
| `--limit <int>` | `5` | How many recent job postings to include in the preview digest. |
| `--staging` | `False` | Read postings from the staging database (`.env.stage`). |
| `--personalized` | `False` | Preview the personalized (per-user) digest. |
| `--heartbeat` | `False` | Preview the zero-match heartbeat email. |
| `--save-html <path>` | `""` | Save the rendered HTML to a file instead of sending it. |
| `--simulate-volume <int>` | `0` | Simulate N jobs to preview the high-volume layout. |

### `python -m scripts.validate_companies`
Validates that every company in `seed/companies.json` has an active public ATS feed. Exits with code 1 if >5% of feeds fail.

### `python -m scripts.search_and_seed_companies`
Searches, validates, and adds companies hosted on supported ATS platforms (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Teamtailor) into `seed/companies.json`.

| Flag | Default | Description |
|------|---------|-------------|
| `--search <query>` | `""` | Search for a specific company keyword/name across all supported ATS platforms. |
| `--target <int>` | `0` | Target total number of companies to expand the seed dataset to (e.g. `1500`, `2500`). |
| `--platform <name>` | `""` | Limit search or candidate pool to a specific ATS platform (`greenhouse`, `lever`, `ashby`, `workday`, `smartrecruiters`, `teamtailor`). |
| `--limit <int>` | `0` | Maximum number of new verified companies to add. |
| `--min-jobs <int>` | `1` | Require at least this many active postings on the feed to qualify. |
| `--concurrency <int>` | `30` | Number of concurrent validation probes. |
| `--dry-run` | `False` | Probe and display found feeds without modifying `seed/companies.json`. |
| `--seed-file <path>` | `seed/companies.json` | Path to seed file. |

---

## Engineering notes

Things we learned the hard way, now encoded as tests:

- **Ashby soft-throttles** with HTTP 200 + null payloads instead of 429s. Every GraphQL call retries with backoff; Ashby requests are serialized behind one lock with a 0.5 s pause.
- **Workday's Cloudflare challenges per pod** (wd1, wd5, ...). Request starts are spaced 1 s apart per pod, and a challenged pod is left alone for a day. See [`docs/workday_cloudflare/README.md`](docs/workday_cloudflare/README.md).
- **Workday's `limit` silently caps at 20.** Ask for more and it returns an *empty array* — indistinguishable from end-of-results. Pagination trusts nothing.
- **Links must be deterministic.** Workday's API path returns raw JSON in a browser, and its detail endpoint intermittently blips — so human-facing URLs are constructed from listing data, never from a network response.
- **Filter before persistence.** Only postings that match at least one user's profile are stored, not the ~50,000 scanned, which keeps the database tiny and makes dedup semantics obvious.
- **Descriptions are scraped but never stored** — they're consumed in-memory during matching and discarded.

---

<div align="center">

Started for exactly one job seeker. If that's you: fork it, edit `profile.json`, deploy in an afternoon.

</div>
