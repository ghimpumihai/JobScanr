"""Detail-page enrichment for listings that ship without descriptions.

Ashby, SmartRecruiters, and Workday expose descriptions on detail endpoints.
Other providers keep their listing data as-is.

Enrichment runs AFTER a cheap title/location prefilter so we only pay
one extra request per plausible candidate, not per listing.
"""

import asyncio
import logging
import re

import httpx

from config import PROFILE
from jobs.match import _any_word, _normalize
from models import JobPosting
from scrapers.ashby import AshbyClient
from scrapers.base import BlockedByChallenge, strip_html
from scrapers.smartrecruiters import SmartRecruitersClient
from scrapers.workday import WorkdayClient

logger = logging.getLogger(__name__)

CONCURRENCY = 8
_DETAIL_CLIENTS = {"ashby": AshbyClient, "smartrecruiters": SmartRecruitersClient, "workday": WorkdayClient}

# Salary ranges embedded in description text ("€48k – €55k",
# "$120,000-$140,000", "£40-45k"). Employers rarely fill structured
# salary fields, but many paste ranges into the description.
SALARY_RE = re.compile(
    r"(?:€|\$|£|EUR|USD|GBP)\s?\d{1,3}(?:[.,]\d{3})*(?:\s?[kK])?"
    r"(?:\s?[–\-—to]{1,3}\s?"
    r"(?:€|\$|£|EUR|USD|GBP)?\s?\d{1,3}(?:[.,]\d{3})*(?:\s?[kK])?)?"
)


def _parse_amount(s: str) -> int | None:
    """'48k' -> 48000 · '120,000' -> 120000 · 'x' -> None"""
    s = s.strip()
    mult = 1000 if s[-1:] in ("k", "K") else 1
    digits = re.sub(r"[^\d]", "", s)
    return int(digits) * mult if digits else None


def extract_compensation(text: str | None) -> str | None:
    """First plausible ANNUAL salary range found in free text.

    Deliberately rejects the classic false positives: company-metric
    numbers ('€800M+ in ARR', '40K+ customers'), hourly rates, and any
    figure too small to be an annual salary."""
    if not text:
        return None
    t = re.sub(r"\s+", " ", text)

    for m in SALARY_RE.finditer(t):
        token = m.group(0)
        # '€800M+', '$2B+' — company metrics, not salaries
        rest = t[m.end() : m.end() + 3].lstrip()
        if rest[:1] in ("M", "B"):
            continue
        values = [_parse_amount(x) for x in re.findall(r"\d[\d,.]*\s?[kK]?", token)]
        values = [v for v in values if v]
        if not values:
            continue
        if max(values) >= 1_000_000:
            continue
        # bare '€800' is a monthly stipend at best; '€48k' or '£67,575' is real
        if max(values) < 10_000 and not re.search(r"[kK]\s?$", token):
            continue
        # hourly gigs
        if re.match(r"\s*/?\s*h(\.|our)?", t[m.end() :], re.IGNORECASE):
            continue
        # revenue/funding marketing copy
        context = t[max(0, m.start() - 45) : m.end() + 45]
        if re.search(r"\b(ARR|MRR|revenue|funding|raised|valuation)\b", context, re.IGNORECASE):
            continue
        return re.sub(r"\s+", "", token) or None
    return None


def passes_prefilter(job: JobPosting | dict, p: dict | None = None) -> bool:
    """Cheap gate mirroring matches_profile's first three checks: whether a
    description-less listing is worth an enrichment request.

    Workday listings often carry vague locations ("2 Locations") that only
    the detail fetch resolves — so the location gate is waived there."""
    p = p or PROFILE
    title = _normalize(job.get("title"))
    headline = f"{title} {_normalize(job.get('location'))}"
    is_workday = "|" in (job.get("ats_identifier") or "")

    if not _any_word(p["titles"], title):
        return False
    if not _any_word(p.get("levels", []), title):
        return False
    if not is_workday and not any(loc in headline for loc in map(_normalize, p["locations"])):
        return False
    if _any_word(p.get("excluded_title_keywords", []), title):
        return False
    return True


def passes_prefilter_multiuser(job: JobPosting | dict, active_users: list[dict], base: dict | None = None) -> bool:
    """Evaluate whether a description-less job passes prefilter for ANY active user.

    Each user's filters are layered over ``base`` (the same rule the matcher uses), so a profile missing a
    key falls back to the default instead of raising.
    """
    if not active_users:
        return passes_prefilter(job, base) if base else passes_prefilter(job)
    base = base or PROFILE
    for u in active_users:
        try:
            if passes_prefilter(job, {**base, **(u.get("profile_filters") or {})}):
                return True
        except Exception:  # one malformed user profile must not stop the daily run
            logger.debug("Skipping malformed profile_filters for user %s", u.get("id"), exc_info=True)
    return False


def _needs_enrichment(job: JobPosting | dict) -> bool:
    return (
        job.get("description") is None
        and job.get("ats_identifier") is not None
        and job.get("ats_platform") in _DETAIL_CLIENTS
    )


async def _fetch_detail(job: JobPosting | dict, client: httpx.AsyncClient) -> dict | None:
    platform = job.get("ats_platform", "")
    detail_client = _DETAIL_CLIENTS.get(platform)
    ident = job.get("ats_identifier")
    if detail_client is None or ident is None:
        return None
    # Detail endpoints throttle intermittently right after big scrapes;
    # back off patiently — candidates are few and links no longer depend
    # on this succeeding (workday builds those from the listing itself).
    for attempt in range(3):
        try:
            posting = job["external_path"] if platform == "workday" else job["external_id"]
            detail = await detail_client(client).get_job_detail(ident, posting)
            if detail is not None and detail.get("descriptionHtml"):
                return detail
        except BlockedByChallenge:
            return None  # retrying a challenge only adds load; the host breaker skips the rest
        except Exception as exc:
            logger.debug(
                "Detail fetch attempt %d/3 failed for %s (%s): %s",
                attempt + 1,
                ident,
                job.get("external_id"),
                exc,
            )
        await asyncio.sleep(3.0 * (attempt + 1))
    return None


async def enrich_jobs(
    jobs: list[JobPosting | dict], client: httpx.AsyncClient, p: dict | None = None
) -> list[JobPosting | dict]:
    """Fill descriptions for candidates lacking them. Failures are silent:
    an unenriched job still gets matched on title/location."""
    # p=None: the caller already filtered across every user; re-filtering with the default profile would
    # drop jobs only another user's profile accepts.
    targets = [j for j in jobs if _needs_enrichment(j) and (p is None or passes_prefilter(j, p))]
    if not targets:
        return jobs

    sem = asyncio.Semaphore(CONCURRENCY)

    async def one(job: dict):
        async with sem:
            return job, await _fetch_detail(job, client)

    results = await asyncio.gather(*(one(t) for t in targets))
    failures = 0
    for job, detail in results:
        if not detail or not detail.get("descriptionHtml"):
            failures += 1
        if not detail:
            continue
        desc = detail.get("descriptionHtml")
        if desc:
            job["description"] = strip_html(desc)
        if detail.get("applicationDeadline"):
            job["application_deadline"] = detail["applicationDeadline"]
        tiers = detail.get("compensationTiers") or []
        summaries = [t.get("tierSummary") for t in tiers if t.get("tierSummary")]
        if summaries:
            job["compensation"] = "; ".join(summaries)
        if detail.get("locationText"):
            job["location"] = detail["locationText"]
        if detail.get("externalUrl") and job["ats_platform"] != "smartrecruiters":
            # SmartRecruiters' listing URL is stable; its detail URL can change with the title.
            job["url"] = detail["externalUrl"]
    if failures:
        logger.warning(
            "enrichment: %d/%d detail fetches incomplete (links/descriptions may be stale)", failures, len(targets)
        )
    return jobs
