"""Scan production scrape logs/failures, discover & verify working ATS links, and update seed/companies.json.

Usage:
  python -m scripts.scan_and_fix_links --log-file scrape.log --report-file fix_report.md
  python -m scripts.scan_and_fix_links --failures-file failures.json
"""

import argparse
import asyncio
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

import httpx

from ats_identifiers import identifier_error
from scripts.ai_fixer import (
    is_plausible_candidate,
    is_vendor_self_board,
)
from scripts.validate_companies import (
    ALIASES,
    CHECKS,
    SIGNATURES,
    check_workday,
    construct_career_url,
    has_active_jobs,
)

SEED_FILE = Path(__file__).parent.parent / "seed" / "companies.json"
DEFAULT_REPORT_FILE = Path(__file__).parent.parent / "fix_report.md"
DEFAULT_MANUAL_REVIEW_FILE = Path(__file__).parent.parent / "manual_review.md"
CONCURRENCY = 8
TIMEOUT = 15.0
UA = "JobScanr/0.1 (personal job alert; automated link fixer)"

FAIL_LINE_RE = re.compile(r"^\s*(?:FAIL\s+)?(?P<name>[^()]+?)\s+\((?P<platform>[a-zA-Z0-9_-]+)\):\s*(?P<error>.*)$")


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def parse_failures_from_log(log_text: str) -> list[dict]:
    failures = []
    seen = set()
    for line in log_text.splitlines():
        line = line.strip()
        if not line:
            continue
        m = FAIL_LINE_RE.match(line)
        if m:
            name = m.group("name").strip()
            platform = m.group("platform").strip()
            error = m.group("error").strip()
            key = (name.lower(), platform.lower())
            if key not in seen:
                seen.add(key)
                failures.append(
                    {
                        "company_name": name,
                        "ats_platform": platform,
                        "error": error,
                        "is_404": "404" in error or "Not Found" in error,
                    }
                )
        elif "404" in line or "Client error" in line:
            # Fallback scan for lines containing 404
            pass
    return failures


async def verify_ats(client: httpx.AsyncClient, platform: str, ident: str) -> tuple[bool, str]:
    check = CHECKS.get(platform)
    if not check:
        return False, f"unsupported platform {platform}"
    problem = identifier_error(
        platform, ident
    )  # search results and LLM output are untrusted: never put them in a URL unchecked
    if problem:
        return False, f"invalid identifier {ident!r}: {problem}"
    try:
        return await check(client, ident)
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


def fingerprint_url_and_html(url: str, html_text: str) -> tuple[str, str] | None:
    haystack = url + " " + (html_text[:200_000] if html_text else "")
    for platform, pattern in SIGNATURES:
        m = pattern.search(haystack)
        if m:
            if platform == "workday":
                tenant, wd, site = m.group(1), m.group(2), m.group(3)
                return platform, f"{tenant}|{wd}|{site}"
            return platform, m.group(1)
    return None


async def probe_career_url(client: httpx.AsyncClient, url: str) -> tuple[str, str, str] | None:
    """Follow redirects and search for ATS signature in URL and HTML.
    Returns (platform, identifier, final_url) if found.
    """
    if not url:
        return None
    try:
        r = await client.get(url, follow_redirects=True)
        final_url = str(r.url)
        found = fingerprint_url_and_html(final_url, r.text)
        if found:
            return found[0], found[1], final_url
    except Exception:
        pass

    # Try common subpaths if original URL failed
    try:
        parsed = urlparse(url)
        base = f"{parsed.scheme}://{parsed.netloc}"
        for path in ["/careers", "/jobs"]:
            alt_url = base + path
            if alt_url == url:
                continue
            try:
                r = await client.get(alt_url, follow_redirects=True)
                if r.status_code == 200:
                    found = fingerprint_url_and_html(str(r.url), r.text)
                    if found:
                        return found[0], found[1], str(r.url)
            except Exception:
                continue
    except Exception:
        pass

    return None


async def probe_workday_clusters(client: httpx.AsyncClient, tenant: str) -> str | None:
    """Check wd1..wd6 for Workday career site."""
    for wd in [5, 3, 4, 2, 6, 1]:
        host = f"https://{tenant}.wd{wd}.myworkdayjobs.com"
        try:
            r = await client.get(f"{host}/robots.txt")
            if r.status_code != 200:
                continue
            m = re.search(r"Sitemap:\s*\S+?/([^/]+)/siteMap\.xml", r.text or "")
            if m:
                site = m.group(1)
                ident = f"{tenant}|wd{wd}|{site}"
                ok, _ = await check_workday(client, ident)
                if ok:
                    return ident
        except Exception:
            continue
    return None


def generate_candidate_identifiers(company: dict) -> list[str]:
    name = company.get("company_name") or company.get("name") or ""
    current_ident = company.get("ats_identifier") or ""
    slug = slugify(name)
    variants = [slug]
    if current_ident and current_ident != slug:
        variants.append(current_ident)
    for alias in ALIASES.get(name.lower(), []):
        variants.append(alias)
    variants.extend(
        [
            f"{slug}hq",
            f"{slug}careers",
            f"{slug}-careers",
            f"{slug}jobs",
            f"{slug}inc",
            f"{slug}tech",
        ]
    )
    if "-" in current_ident:
        variants.append(current_ident.replace("-", ""))
    return list(dict.fromkeys(v for v in variants if v))


async def recover_company(client: httpx.AsyncClient, company: dict) -> dict:
    """Attempt recovery for a failed company. Returns resolution dict."""
    name = company.get("company_name") or company.get("name") or ""
    old_platform = company.get("ats_platform")
    old_ident = company.get("ats_identifier")
    career_url = company.get("career_url") or ""

    res = {
        "company_name": name,
        "old_platform": old_platform,
        "old_ident": old_ident,
        "career_url": career_url,
        "status": "unresolved",
        "new_platform": None,
        "new_ident": None,
        "new_career_url": None,
        "verification_detail": None,
        "reason": None,
    }

    # Step 1: Check if old endpoint is actually still valid (transient glitch)
    if old_platform and old_ident:
        ok, detail = await verify_ats(client, old_platform, old_ident)
        if ok:
            res["status"] = "transient"
            res["reason"] = f"old endpoint now responding ({detail})"
            return res

    # Step 2: Try career_url redirects & page fingerprinting
    if career_url:
        hit = await probe_career_url(client, career_url)
        if hit:
            plat, ident, final_url = hit
            if not is_vendor_self_board(name, plat, ident) and is_plausible_candidate(name, plat, ident):
                ok, detail = await verify_ats(client, plat, ident)
                if ok:
                    if plat == old_platform and ident == old_ident:
                        res["status"] = "transient"
                        res["reason"] = f"old endpoint responding via career URL ({detail})"
                        return res
                    if has_active_jobs(detail):
                        res["status"] = "recovered"
                        res["new_platform"] = plat
                        res["new_ident"] = ident
                        res["new_career_url"] = final_url
                        res["verification_detail"] = detail
                        res["reason"] = f"fingerprinted from career URL ({plat}/{ident})"
                        return res

    # Step 3: Probe candidate slug variants across supported platforms
    candidates = generate_candidate_identifiers(company)
    # Priority order: try old platform first, then ashby, greenhouse, lever (workday probed via clusters in Step 4)
    platform_order = [p for p in [old_platform, "ashby", "greenhouse", "lever"] if p in CHECKS and p != "workday"]
    seen_platforms = set()
    ordered_platforms = []
    for p in platform_order:
        if p not in seen_platforms:
            ordered_platforms.append(p)
            seen_platforms.add(p)

    for plat in ordered_platforms:
        for ident in candidates:
            if plat == old_platform and ident == old_ident:
                continue
            if is_vendor_self_board(name, plat, ident) or not is_plausible_candidate(name, plat, ident):
                continue
            ok, detail = await verify_ats(client, plat, ident)
            if ok and has_active_jobs(detail):
                res["status"] = "recovered"
                res["new_platform"] = plat
                res["new_ident"] = ident
                res["new_career_url"] = construct_career_url(plat, ident)
                res["verification_detail"] = detail
                res["reason"] = f"verified candidate {plat}/{ident}"
                return res

    # Step 4: If Workday, probe clusters
    if old_platform == "workday" or "myworkdayjobs.com" in career_url:
        tenant = old_ident.split("|")[0] if old_ident and "|" in old_ident else slugify(name)
        wd_ident = await probe_workday_clusters(client, tenant)
        if wd_ident:
            if not is_vendor_self_board(name, "workday", wd_ident) and is_plausible_candidate(
                name, "workday", wd_ident
            ):
                ok, detail = await verify_ats(client, "workday", wd_ident)
                if ok:
                    if wd_ident == old_ident:
                        res["status"] = "transient"
                        res["reason"] = f"old workday cluster responding ({detail})"
                        return res
                    if has_active_jobs(detail):
                        res["status"] = "recovered"
                        res["new_platform"] = "workday"
                        res["new_ident"] = wd_ident
                        res["new_career_url"] = construct_career_url("workday", wd_ident)
                        res["verification_detail"] = detail
                        res["reason"] = f"verified workday cluster ({wd_ident})"
                        return res

    res["status"] = "unrecoverable"
    res["reason"] = "no live ATS coordinates could be verified"
    return res


def apply_fixes_to_companies(companies: list[dict], recoveries: list[dict]) -> tuple[list[dict], int]:
    """Updates companies list in-place with verified recoveries. Returns (updated_list, count)."""
    by_name = {c["company_name"].lower(): c for c in companies}
    by_ident = {(c["ats_platform"], c["ats_identifier"]): c for c in companies}
    existing_keys = set(by_ident.keys())

    fixed_count = 0
    for r in recoveries:
        if r["status"] not in ("recovered", "recovered_by_ai"):
            continue
        new_plat = r.get("new_platform")
        new_ident = r.get("new_ident")
        if not new_plat or not new_ident:
            continue
        if new_plat not in CHECKS or identifier_error(new_plat, new_ident):
            r["status"] = "unrecoverable"
            r["reason"] = f"rejected malformed identifier {new_ident!r}"
            continue

        comp = by_ident.get((r["old_platform"], r["old_ident"])) or by_name.get(r["company_name"].lower())
        if not comp:
            continue

        target_key = (new_plat, new_ident)
        comp_key = (comp.get("ats_platform"), comp.get("ats_identifier"))

        # If target ATS coordinate is already tracked by another company entry,
        # mutating comp would create a duplicate (platform, identifier) tuple.
        # Instead, mark this stale entry to be pruned since the active board is already present.
        if target_key in existing_keys and target_key != comp_key:
            r.setdefault("old_platform", comp.get("ats_platform"))
            r.setdefault("old_ident", comp.get("ats_identifier"))
            r["status"] = "remove"
            r["reason"] = f"pruned duplicate: active board already tracked as {new_plat}/{new_ident}"
            continue

        old_k = comp_key
        comp["ats_platform"] = new_plat
        comp["ats_identifier"] = new_ident
        new_url = r.get("new_career_url") or construct_career_url(new_plat, new_ident)
        if new_url:
            comp["career_url"] = new_url
        fixed_count += 1

        existing_keys.discard(old_k)
        existing_keys.add(target_key)
        by_ident[target_key] = comp
    return companies, fixed_count


def remove_companies_from_seed(companies: list[dict], to_remove: list[dict]) -> tuple[list[dict], int]:
    """Removes obsolete companies from seed list. Returns (updated_list, count_removed)."""
    remove_keys = {
        (r["old_platform"], r["old_ident"]) for r in to_remove if r.get("old_platform") and r.get("old_ident")
    }
    remove_names = {
        r["company_name"].lower()
        for r in to_remove
        if r.get("company_name") and not (r.get("old_platform") and r.get("old_ident"))
    }

    filtered = []
    removed_count = 0
    for c in companies:
        key = (c.get("ats_platform"), c.get("ats_identifier"))
        name = (c.get("company_name") or "").lower()
        if key in remove_keys or name in remove_names:
            removed_count += 1
        else:
            filtered.append(c)
    return filtered, removed_count


def _md(value: object) -> str:
    """Text from search results and an LLM goes into a table in a commit message, PR body and issue: keep it in its
    cell (no pipes or newlines) and keep an @name from notifying anyone."""
    text = " ".join(str(value).split()).replace("|", "\\|")
    return re.sub(r"@(?=\w)", "@\u200b", text)


def generate_report_markdown(recoveries: list[dict], failures_count: int) -> str:
    recovered_det = [r for r in recoveries if r["status"] == "recovered"]
    recovered_ai = [r for r in recoveries if r["status"] == "recovered_by_ai"]
    transient = [r for r in recoveries if r["status"] == "transient"]
    removed = [r for r in recoveries if r["status"] == "remove"]
    unrecoverable = [r for r in recoveries if r["status"] in ("unrecoverable", "unresolved")]

    total_fixed = len(recovered_det) + len(recovered_ai)

    lines = [
        "# Automated ATS Link Repair & Triage Report",
        "",
        "## Summary",
        f"- **Scanned Failures / Errors**: {failures_count}",
        f"- **Successfully Verified & Fixed**: {total_fixed} (Deterministic: {len(recovered_det)}, AI: {len(recovered_ai)})",
        f"- **Pruned from Seed (No Supported ATS)**: {len(removed)}",
        f"- **Transient (Self-Resolved)**: {len(transient)}",
        f"- **Unrecoverable (Requires Manual Review)**: {len(unrecoverable)}",
        "",
    ]

    if recovered_det:
        lines.append("## Verified Fixes (Deterministic)")
        lines.append("| Company | Old ATS | New ATS | Verified Jobs | Note |")
        lines.append("|---|---|---|---|---|")
        for r in recovered_det:
            old_str = f"{r['old_platform']}/{r['old_ident']}"
            new_str = f"{r['new_platform']}/{r['new_ident']}"
            detail = r.get("verification_detail") or "OK"
            reason = r.get("reason") or ""
            lines.append(f"| {_md(r['company_name'])} | `{old_str}` | `{new_str}` | {_md(detail)} | {_md(reason)} |")
        lines.append("")

    if recovered_ai:
        lines.append("## Verified Fixes (AI-Discovered)")
        lines.append("| Company | Old ATS | New ATS | Verified Jobs | AI Reasoning |")
        lines.append("|---|---|---|---|---|")
        for r in recovered_ai:
            old_str = f"{r['old_platform']}/{r['old_ident']}"
            new_str = f"{r['new_platform']}/{r['new_ident']}"
            detail = r.get("verification_detail") or "OK"
            reason = r.get("reason") or ""
            lines.append(f"| {_md(r['company_name'])} | `{old_str}` | `{new_str}` | {_md(detail)} | {_md(reason)} |")
        lines.append("")

    if removed:
        lines.append("## Removed Companies (Pruned from `seed/companies.json`)")
        lines.append("| Company | Former ATS | Reason / Detection |")
        lines.append("|---|---|---|")
        for r in removed:
            old_str = f"{r['old_platform']}/{r['old_ident']}"
            reason = r.get("reason") or "No live board on supported ATS platforms"
            lines.append(f"| {_md(r['company_name'])} | `{old_str}` | {_md(reason)} |")
        lines.append("")

    if unrecoverable:
        lines.append("## Unrecoverable Failures (Manual Review Needed)")
        lines.append("| Company | Current ATS | Issue |")
        lines.append("|---|---|---|")
        for r in unrecoverable:
            cur_str = f"{r['old_platform']}/{r['old_ident']}"
            reason = r.get("reason") or "unresolved"
            lines.append(f"| {_md(r['company_name'])} | `{cur_str}` | {_md(reason)} |")
        lines.append("")

    return "\n".join(lines)


def generate_manual_review_markdown(recoveries: list[dict]) -> str:
    """Generates focused markdown report containing only broken links that require manual review."""
    unrecoverable = [r for r in recoveries if r["status"] in ("unrecoverable", "unresolved")]
    if not unrecoverable:
        return ""

    seen = set()
    unique_unrecoverable = []
    for r in unrecoverable:
        key = (r.get("company_name", "").lower(), r.get("old_platform", "").lower(), r.get("old_ident", "").lower())
        if key not in seen:
            seen.add(key)
            unique_unrecoverable.append(r)

    lines = [
        "# ATS Career Links Needing Manual Review",
        "",
        "The following ATS career links failed scraping and could not be automatically recovered. Please verify these links manually:",
        "",
        "| Company | Current ATS | Career Link | Issue |",
        "|---|---|---|---|",
    ]
    for r in unique_unrecoverable:
        plat = r.get("old_platform") or ""
        ident = r.get("old_ident") or ""
        cur_str = f"{plat}/{ident}" if plat or ident else "unknown"
        link = r.get("career_url") or (construct_career_url(plat, ident) if plat and ident else "")
        link_str = link if link else "N/A"
        reason = r.get("reason") or "unresolved"
        lines.append(f"| {_md(r['company_name'])} | `{cur_str}` | {_md(link_str)} | {_md(reason)} |")
    lines.append("")
    return "\n".join(lines)


async def main_async(args) -> int:
    # 1. Load companies.json
    companies_path = Path(args.companies_file)
    if not companies_path.exists():
        print(f"Error: companies file not found at {companies_path}", file=sys.stderr)
        return 1
    companies = json.loads(companies_path.read_text(encoding="utf-8"))
    comp_by_name = {c["company_name"].lower(): c for c in companies}
    comp_by_ident = {(c["ats_platform"], c["ats_identifier"]): c for c in companies}

    # 2. Collect failures
    failures: list[dict] = []
    loaded_failures_file = False
    if args.failures_file and Path(args.failures_file).exists():
        try:
            failures = json.loads(Path(args.failures_file).read_text())
            loaded_failures_file = True
            print(f"Loaded {len(failures)} failures from {args.failures_file}")
            # Companies turned away by a Cloudflare challenge are healthy boards we could not reach: never
            # attempt link recovery or pruning on them.
            blocked_count = sum(1 for f in failures if f.get("blocked"))
            if blocked_count:
                failures = [f for f in failures if not f.get("blocked")]
                print(f"Ignoring {blocked_count} companies blocked by a bot challenge (not broken links).")
        except Exception as exc:
            print(f"Warning: could not parse failures file: {exc}", file=sys.stderr)

    if not failures and not loaded_failures_file and args.log_file and Path(args.log_file).exists():
        log_text = Path(args.log_file).read_text()
        failures = parse_failures_from_log(log_text)
        print(f"Parsed {len(failures)} failures from {args.log_file}")

    if not failures and not loaded_failures_file and not sys.stdin.isatty():
        stdin_text = sys.stdin.read()
        if stdin_text.strip():
            failures = parse_failures_from_log(stdin_text)
            print(f"Parsed {len(failures)} failures from stdin")

    if not failures:
        print("No failures detected in logs or failures file. Nothing to fix.")
        report_md = "# Automated ATS Link Repair Report\n\nNo failures detected in daily run."
        Path(args.report_file).write_text(report_md)
        return 0

    # 3. Match failures with companies
    targets = []
    for f in failures:
        name = f.get("company_name") or ""
        plat = f.get("ats_platform") or ""
        ident = f.get("ats_identifier") or ""
        c = comp_by_ident.get((plat, ident)) or comp_by_name.get(name.lower())
        if c:
            targets.append(
                {
                    "company_name": c["company_name"],
                    "ats_platform": c["ats_platform"],
                    "ats_identifier": c["ats_identifier"],
                    "career_url": c.get("career_url"),
                    "error": f.get("error", ""),
                }
            )
        else:
            targets.append(
                {
                    "company_name": name,
                    "ats_platform": plat,
                    "ats_identifier": ident,
                    "career_url": f.get("career_url"),
                    "error": f.get("error", ""),
                }
            )

    print(f"Attempting link repair for {len(targets)} failed company boards...\n")

    # 4. Probe & verify recoveries
    sem = asyncio.Semaphore(CONCURRENCY)

    async def bounded_recover(client, comp):
        async with sem:
            try:
                return await asyncio.wait_for(recover_company(client, comp), timeout=45.0)
            except (TimeoutError, asyncio.TimeoutError):
                print(f"Warning: deterministic recovery timed out for {comp.get('company_name')}")
                return {
                    "company_name": comp.get("company_name", ""),
                    "old_platform": comp.get("ats_platform"),
                    "old_ident": comp.get("ats_identifier"),
                    "career_url": comp.get("career_url", ""),
                    "status": "unrecoverable",
                    "new_platform": None,
                    "new_ident": None,
                    "new_career_url": None,
                    "verification_detail": None,
                    "reason": "recovery timed out",
                }

    async with httpx.AsyncClient(timeout=TIMEOUT, headers={"User-Agent": UA}, follow_redirects=True) as client:
        recoveries = list(await asyncio.gather(*(bounded_recover(client, t) for t in targets)))

        # 4b. AI Triage for unrecoverable targets
        arg_ai = getattr(args, "ai", None)
        arg_no_ai = getattr(args, "no_ai", False)
        enable_ai = arg_ai if arg_ai is not None else (os.environ.get("GROQ_API_KEY") is not None and not arg_no_ai)
        if enable_ai:
            unresolved_indices = [i for i, r in enumerate(recoveries) if r["status"] == "unrecoverable"]
            if unresolved_indices:
                # Cap the maximum number of AI triage attempts per run to protect workflow runtime
                MAX_AI_TRIAGE_TARGETS = 25
                triage_indices = unresolved_indices[:MAX_AI_TRIAGE_TARGETS]
                if len(unresolved_indices) > MAX_AI_TRIAGE_TARGETS:
                    print(
                        f"\nCapping AI triage to {MAX_AI_TRIAGE_TARGETS} targets "
                        f"(out of {len(unresolved_indices)} unresolved) to protect run timeout."
                    )

                print(f"\nInvoking AI triage for {len(triage_indices)} unresolved companies...")
                from scripts.ai_fixer import triage_company_with_ai

                ai_sem = asyncio.Semaphore(3)

                async def bounded_ai(idx):
                    async with ai_sem:
                        target_comp = targets[idx]
                        try:
                            ai_res = await asyncio.wait_for(
                                triage_company_with_ai(client, target_comp),
                                timeout=30.0,
                            )
                        except (TimeoutError, asyncio.TimeoutError):
                            print(f"Warning: AI triage timed out for {target_comp.get('company_name')}")
                            ai_res = {"status": "unresolved", "reason": "AI triage timed out"}
                        return idx, ai_res

                ai_results = await asyncio.gather(*(bounded_ai(i) for i in triage_indices))
                for idx, ai_res in ai_results:
                    if ai_res["status"] in ("recovered_by_ai", "remove"):
                        recoveries[idx] = ai_res
                    elif ai_res["status"] == "unresolved":
                        recoveries[idx]["reason"] = ai_res.get("reason") or recoveries[idx].get("reason")

    # 5. Apply fixes to seed/companies.json
    fixed_count = 0
    removed_count = 0
    if not getattr(args, "dry_run", False):
        companies, fixed_count = apply_fixes_to_companies(companies, recoveries)

        if getattr(args, "prune", True):
            to_remove = [r for r in recoveries if r["status"] == "remove"]
            if to_remove:
                max_pct = getattr(args, "max_remove_pct", 0.15)
                max_removals = max(5, int(len(companies) * max_pct))
                if len(to_remove) > max_removals:
                    print(
                        f"WARNING: Removal circuit breaker triggered ({len(to_remove)} > max {max_removals}). "
                        f"Skipping pruning to prevent accidental mass deletion."
                    )
                else:
                    companies, removed_count = remove_companies_from_seed(companies, to_remove)
                    print(f"Successfully pruned {removed_count} company/companies with no supported ATS from seed.")

        if fixed_count > 0 or removed_count > 0:
            companies_path.write_text(json.dumps(companies, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            print(f"Updated {companies_path} ({fixed_count} fixed, {removed_count} pruned).")

            # Optional DB sync
            if args.sync_db:
                try:
                    from db import queries

                    written = queries.upsert_companies(companies)
                    print(f"Synchronized {written} companies to database.")
                    if removed_count > 0:
                        prune_keys = [
                            (r["old_platform"], r["old_ident"])
                            for r in recoveries
                            if r["status"] == "remove" and r.get("old_platform") and r.get("old_ident")
                        ]
                        deleted = queries.delete_companies_batch(prune_keys)
                        print(f"Deleted {deleted} pruned company row(s) from database.")
                except Exception as db_exc:
                    print(f"Note: Database sync skipped/failed: {db_exc}")

    # 6. Generate report
    report_md = generate_report_markdown(recoveries, len(targets))
    Path(args.report_file).write_text(report_md)
    print(f"\nRepair report written to {args.report_file}:")
    print(report_md)

    manual_review_file = getattr(args, "manual_review_file", None)
    if manual_review_file:
        manual_md = generate_manual_review_markdown(recoveries)
        manual_path = Path(manual_review_file)
        if manual_md:
            manual_path.write_text(manual_md)
            print(f"\nManual review report written to {manual_review_file}:")
            print(manual_md)
        elif manual_path.exists():
            manual_path.unlink()

    return 0


def main():
    parser = argparse.ArgumentParser(description="Scan scrape logs, discover & verify ATS fixes.")
    parser.add_argument("--log-file", type=str, default=None, help="path to scrape log output (e.g. scrape.log)")
    parser.add_argument("--failures-file", type=str, default=None, help="path to structured failures JSON")
    parser.add_argument("--companies-file", type=str, default=str(SEED_FILE), help="path to seed/companies.json")
    parser.add_argument(
        "--report-file", type=str, default=str(DEFAULT_REPORT_FILE), help="path to output markdown report"
    )
    parser.add_argument(
        "--manual-review-file",
        type=str,
        default=str(DEFAULT_MANUAL_REVIEW_FILE),
        help="path to output manual review markdown file for unrecoverable links (default: manual_review.md)",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="discover and verify fixes without modifying companies.json"
    )
    parser.add_argument("--sync-db", action="store_true", help="sync database directly if connection available")
    parser.add_argument(
        "--ai", action="store_true", default=None, help="enable AI search & triage for unrecoverable links"
    )
    parser.add_argument("--no-ai", action="store_true", help="disable AI search & triage")
    parser.add_argument(
        "--prune", action="store_true", default=True, help="remove companies confirmed to have no supported ATS"
    )
    parser.add_argument(
        "--no-prune", action="store_false", dest="prune", help="do not remove unsupported companies from seed"
    )
    parser.add_argument(
        "--max-remove-pct",
        type=float,
        default=0.15,
        help="circuit breaker max fraction of companies removable in one run (default: 0.15)",
    )
    args = parser.parse_args()

    sys.exit(asyncio.run(main_async(args)))


if __name__ == "__main__":
    main()
