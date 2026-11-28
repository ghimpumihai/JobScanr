# Project Constitution & Architectural Invariants

> **Repository**: JobScanr  
> **Framework Reference**: [GitHub Spec Kit](https://github.com/github/spec-kit)  
> **Status**: Living Invariants Contract  
> **Authority**: Mandatory architectural guardrails across all development, planning, and agentic workflows.

---

## 1. Core Invariants & Architectural Non-Negotiables

Every feature, plan, and pull request must strictly comply with the following invariants:

### 1.1 Database Pooler & Network Constraints
- **Session Pooler Mandatory**: The production and staging database is Supabase PostgreSQL. Direct host (`db.<ref>.supabase.co`) is IPv6-only. All connections must use the AWS Session Pooler (`aws-0-*.pooler.supabase.com:5432`) to prevent connection timeouts in IPv4-only and container environments.
- **Connection Release During Long Operations**: Database connection pool connections must NEVER be held open during long-running HTTP operations, external API calls, or worker backoff sleeps (`SELECT ... FOR UPDATE SKIP LOCKED` transactions must release immediately after claiming a row).

### 1.2 In-Memory PDF Lifecycle & CV Storage (Zero-Disk Storage)
- **Zero Temporary Disk Writes**: Authentic candidate resumes (.pdf, .docx, .doc) retrieved from Supabase Storage (`jobs/apply/cv_storage.py`) must be loaded and processed directly in memory (`io.BytesIO`).
- **In-Memory Use Only**: Every consumer of CV bytes works from the in-memory buffer: fill-plan CV text extraction (`jobs/apply/fill_plan.py`), remote fill's file input (`setInputFiles` with a buffer in `web/src/lib/server/remoteApply/fill.ts`), and any future submitter's multipart upload. Temporary files on disk (`/tmp`, workspace root) are prohibited to ensure stateless execution and candidate data privacy.

### 1.3 Job Description Storage
- **No Description Persistence in Database**: Job descriptions are never stored in the PostgreSQL database to conserve storage. They are inspected in-memory during scraping, matching, and enrichment.
- **Lazy Enrichment**: Detail endpoints (Ashby GraphQL, SmartRecruiters detail) are only queried lazily for candidates that pass initial title/location pre-filtering.

### 1.4 Scraper Concurrency & Rate Limiting
- **Concurrency Pools**:
  - Fast platforms (Greenhouse, Lever, SmartRecruiters, Teamtailor): 30-worker semaphore.
  - Workday: No pool; request starts spaced 1 s apart per pod, with a 1-day back-off for a pod that answers with a Cloudflare challenge. Identifiers must strictly follow `tenant|wdN|site`.
  - Ashby: Serialized pacing lock (`asyncio.Lock()` with 0.5s pause) to prevent GraphQL drops and soft-throttling null payloads.
- **Circuit Breakers**:
  - Scrape pipeline aborts if failure rate exceeds 20% (`FAILURE_RATE_LIMIT = 0.2`).
  - Company link pruning is hard-capped at 15% (`--max-remove-pct 0.15`).

### 1.5 ATS Application Submission & Human-in-the-Loop Safety Gate
- **No Automated Submissions**: JobScanr never submits an application on a user's behalf. Greenhouse and Lever accept applications only with the employer's API key (verified 2026-11-23, issue #48), and the other platforms need a key, defeat headless clients with bot challenges, or both. Every application the pipeline stages is `manual_apply`; the user applies on the employer's site.
- **User-Recorded Outcomes**: Only the user moves an application between To Apply (`manual_apply`), Applied (`submitted`) and Not Interested (`dismissed`), and the database enforces which changes are allowed. The pipeline may only move To Apply rows to `stale_closed` when their posting is gone.
- **Remote Fill (spike, issue #129)**: JobScanr may fill an employer's form in a browser the user watches and controls; the user always clicks Submit; JobScanr may record Applied only from the employer's confirmation page, through the same user-scoped status change as Mark as Applied. Never: an automated Submit click, captcha solving, stealth or patched browsers, fingerprint spoofing, or proxies.
- **Reviving Submission**: Automated submission may return only with an employer's own authorization (their API key) for that employer, under a new spec that restores explicit user approval before each submission, the CAPTCHA fallback, and human review of open-ended answers.

---

## 2. Code Quality & Verification Standards

All merged code must satisfy:
1. **Linting**: `ruff check .` with zero errors or warnings.
2. **Formatting**: `ruff format --check .` (120-character line limit).
3. **Static Typing**: `mypy models.py config.py scrapers/` with zero type errors.
4. **Seed Validation**: `python -m scripts.validate_seed_schema` passing cleanly.
5. **Fast Unit Tests**: `python -m pytest tests/` passing 100% with zero regressions. Unit tests must use mock transports (`httpx.MockTransport`) and never make real external HTTP requests or live database mutations.

---

## 3. Spec-Driven Development Workflow

Features and non-trivial changes follow the phased lifecycle:
1. **Specify** (`/spec-specify`): Define requirements, user stories, and acceptance criteria in `.specify/specs/<feature-slug>/spec.md`.
2. **Plan** (`/spec-plan`): Formulate architecture, data flow, and file boundaries in `.specify/specs/<feature-slug>/plan.md`.
3. **Tasks** (`/spec-tasks`): Generate ordered, testable checklist tasks in `.specify/specs/<feature-slug>/tasks.md`.
4. **Implement** (`/spec-implement`): Execute tasks incrementally, verifying code against the spec and tests.
5. **Converge** (`/spec-converge`): Verify full test suites, linters, and type checkers to confirm convergence.
