# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
SvelteKit, Tailwind CSS, TypeScript, @supabase/ssr, Supabase PostgreSQL

## Users
Early-career and mid-level software engineers across Europe (UK, EU, Remote EU) actively searching for verified engineering roles without aggregator spam or ghost jobs.

## Product Purpose
JobScanr automates the discovery and matching of engineering roles from 3,600+ direct company ATS boards (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Teamtailor), providing candidates with daily curated digests and an Inbox where they track what they applied to. It never submits an application: for allowlisted pilot users it can fill a Greenhouse, Lever or Ashby form (with CV-grounded drafts for open questions) in a remote browser the user watches, and the user clicks Submit.

## Positioning
Unlike broad aggregators (LinkedIn, Indeed) that surface stale, duplicate, or ghost postings, JobScanr scans verified first-party career feeds directly (daily digest at 06:00 UTC, Workday every 6 hours), parses ATS-specific question schemas, pre-drafts CV-grounded answers without hallucinations, and gives users transparent human-in-the-loop control with zero automated submits.

## Operating Context
- Daily cadence: The digest run starts at 06:00 UTC (Workday is scanned separately every 6 hours); users receive an editorial HTML email digest on mobile/desktop and move into the web portal's Inbox for review and action.
- High-trust boundary: Job application submission directly impacts a candidate's career reputation. JobScanr never submits: the user applies on the employer's site and records the outcome (Applied / Not interested). In remote fill the user reviews every answer and clicks Submit; Applied is recorded only from the employer's confirmation page.
- ATS Variety: Greenhouse and Lever accept applications only with the employer's API key, and the other platforms need a key, run bot challenges, or both, so every staged application is `manual_apply`. Remote fill (spike, #129) opens Greenhouse, Lever and Ashby forms; precomputed fill plans exist for Greenhouse only.

## Capabilities and Constraints
- Direct ATS scraping across 3,600+ companies (Greenhouse, Lever, SmartRecruiters, Teamtailor, Workday, Ashby) with rate limiters and pacing locks.
- Supabase Auth (Google OAuth with PKCE) with SSR cookie session validation, plus a demo mode for local prototyping.
- Supabase PostgreSQL with Row Level Security (RLS) ensuring strict user data isolation.
- CV PDF/DOCX/DOC upload (2 MB cap) with document security validation (magic-byte sniffing); the original file is attached by remote fill.
- Groq GPT-OSS 120B drafts for open-ended questions (opt-in), strictly grounded in CV facts, with retries, a per-run call budget, per-user redraft caps, and an empty fallback for the user to answer.
- User pause switch (Settings → Daily matching → Paused) stops new matches and digests; operator kill switch (`scripts/remote_apply_kill.py` + `REMOTE_APPLY_ENABLED=false`) closes every remote-fill browser session.

## Brand Commitments
- Two surfaces, two palettes:
  - Web portal: "Night Feed" (#141) — dark only. Canvas `#0c0d10`, raised surfaces `#15171c`, borders `#1d2026` / `#2a2e37`, white text with `#c9cfda` / `#9aa3b2` secondaries, Manrope type. Colour means status only: applied `#3ddc97`, waiting/closed `#f5b84a`, error `#ff7a7a`. Source of truth: `web/src/app.css`.
  - Email digest: "Editorial Digest" (`jobs/notify.py`), light. The rest of this section describes the email.
- Visual identity (email): Clean, high-signal, calm executive utility with zero visual clutter.
- Structural geometry: Standard subtle rounded cards (border-radius 6px–8px), calibrated 1px borders (`#e2e8f0`), clear horizontal dividers (`#f1f5f9`), and compact tabular density.
- Color system:
  - Canvas grounds: Neutral slate background (`#f1f5f9` / `#f8fafc`) and crisp white card containers (`#ffffff`).
  - Primary brand & action blue: `#0a66c2` for titles, links, and pill action buttons (`border-radius: 20px`).
  - Signal Emerald: `#ecfdf5` background with `#047857` text for compensation tags, verified feeds, and active status (`● Radar Active`).
  - Signal Slate: `#f1f5f9` background with `#475569` text for ATS platform tags (`via Greenhouse`, `via Lever`).
  - Amber Warning: `#fffbeb` background with `#92400e` text for review actions and screening prompts.
  - High-contrast Slate text: Slate-900 (`#0f172a`) for titles/headings, Slate-700 (`#334155`) for subtitles/meta, Slate-600 (`#475569`) for body text, and Slate-500 (`#64748b`) for subtle captions.
- Typography System:
  - Clean font stack matching the email: `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`.
  - Tabular monospace font (`ui-monospace, SFMono-Regular, Menlo, monospace`) reserved strictly for timestamps, salary amounts, and attempt tokens.

## Evidence on Hand
- Email digest HTML template (`jobs/notify.py`) containing the exact design language, badge styles, telemetry status cards, and layout rhythm.
- Issue #46: SvelteKit + Tailwind CSS application scaffold and Supabase Auth. Current routes: `/inbox` (with `/inbox/fill` for remote fill), `/settings` (`/profile` redirects there), `/login`.
- Issue #47: CV upload and confirmation, candidate details, search filters, and auto-apply controls.
- Issue #48: Applications dashboard and status tabs, since merged into the Inbox (Inbox / Applied / Not interested / Closed), dark redesign in #141.
- Production and staging Supabase database schema (`db/schema.sql`).
- Grounded LLM question answering spike (`docs/llm_question_answering_spike.md`).
- ATS unauthenticated submission spike (`docs/ats_submission_spike.md`).

## Product Principles
1. Transparent Human-in-the-Loop Control: Automation handles the tedious extraction and drafting, but candidates retain absolute authority over what is submitted in their name.
2. Verified Ground Truth: Zero hallucinations in CV representation, zero ghost jobs from aggregators, direct ATS source links always accessible.
3. Focused Calm: no flashy animations or gamified noise; just fast scanning, clear telemetry, and confident execution, in the dark portal and the light email alike.
4. Fail-Safe Resiliency: If bot protections, rate limits, or schema mismatches occur, the system falls back to the user applying on the employer's site rather than dropping or corrupting anything.

## Accessibility & Inclusion
- WCAG 2.1 AA compliant contrast ratios across Slate text and colored badges.
- Full keyboard navigation for modal drawers, tab bars, and data tables.
- Accessible form validation states with explicit aria-live announcements for ATS parsing feedback and queue updates.
