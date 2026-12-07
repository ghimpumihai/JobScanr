import contextlib
import smtplib
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from db import queries
from jobs import enrich, notify, scrape_and_notify


@pytest.fixture(autouse=True)
def reset_pool():
    queries.close_pool()
    yield
    queries.close_pool()


# ---------------------------------------------------------------------------
# passes_prefilter_multiuser
# ---------------------------------------------------------------------------


def test_passes_prefilter_multiuser_union():
    user_a = {
        "id": 1,
        "profile_filters": {
            "titles": ["frontend engineer"],
            "levels": ["junior"],
            "locations": ["london"],
            "excluded_title_keywords": [],
        },
    }
    user_b = {
        "id": 2,
        "profile_filters": {
            "titles": ["backend engineer"],
            "levels": ["junior"],
            "locations": ["berlin"],
            "excluded_title_keywords": [],
        },
    }

    # Job for User A
    job_a = {"title": "Junior Frontend Engineer", "location": "London, UK"}
    assert enrich.passes_prefilter_multiuser(job_a, [user_a, user_b]) is True

    # Job for User B
    job_b = {"title": "Junior Backend Engineer", "location": "Berlin, Germany"}
    assert enrich.passes_prefilter_multiuser(job_b, [user_a, user_b]) is True

    # Job for neither
    job_c = {"title": "Senior DevOps Engineer", "location": "Paris, France"}
    assert enrich.passes_prefilter_multiuser(job_c, [user_a, user_b]) is False


def test_passes_prefilter_multiuser_empty_users():
    job = {"title": "Junior Software Engineer", "location": "Remote"}
    with patch("jobs.enrich.passes_prefilter", return_value=True) as mock_pf:
        assert enrich.passes_prefilter_multiuser(job, []) is True
        mock_pf.assert_called_once_with(job)


# ---------------------------------------------------------------------------
# db queries: stage_user_applications & notifications
# ---------------------------------------------------------------------------


def test_stage_user_applications_executes():
    mock_conn = MagicMock()
    mock_cur = MagicMock()
    mock_cur.rowcount = 2
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    items = [
        {"job_id": 101, "status": "pending_approval"},
        {"job_id": 102, "status": "manual_apply"},
    ]

    with patch("db.queries.get_connection") as mock_get_conn:
        mock_get_conn.return_value.__enter__.return_value = mock_conn
        written = queries.stage_user_applications(1, items)

        assert written == 2
        mock_cur.executemany.assert_called_once()
        sql, rows = mock_cur.executemany.call_args[0]
        assert "INSERT INTO applications" in sql
        assert rows == [(1, 101, "pending_approval"), (1, 102, "manual_apply")]


def test_get_user_unnotified_matches():
    mock_conn = MagicMock()
    mock_cur = MagicMock()
    mock_cur.fetchall.return_value = [
        (
            501,
            "Junior Dev",
            "Acme Corp",
            "Remote",
            "https://acme.com/jobs/1",
            "€50k",
            "2026-11-01",
            "greenhouse",
            1.0,
        )
    ]
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    with patch("db.queries.get_connection") as mock_get_conn:
        mock_get_conn.return_value.__enter__.return_value = mock_conn
        matches = queries.get_user_unnotified_matches(1)

        assert len(matches) == 1
        assert matches[0]["id"] == 501
        assert matches[0]["title"] == "Junior Dev"
        assert matches[0]["company_name"] == "Acme Corp"


def test_get_user_recent_application_activity():
    mock_conn = MagicMock()
    mock_cur = MagicMock()
    # 3 sequential execute calls: submitted, needs_review, manual_apply
    mock_cur.fetchall.side_effect = [
        [(1, "Role 1", "Corp A", {"confirmation_id": "CONF-123"}, "2026-10-11T10:00:00Z")],
        [(2, "Role 2", "Corp B", "https://corp-b.com/review")],
        [(3, "Role 3", "Corp C", "Berlin", "https://corp-c.com/apply", "€60k")],
    ]
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    with patch("db.queries.get_connection") as mock_get_conn:
        mock_get_conn.return_value.__enter__.return_value = mock_conn
        act = queries.get_user_recent_application_activity(1)

        assert len(act["submitted_today"]) == 1
        assert act["submitted_today"][0]["confirmation"] == "CONF-123"
        assert len(act["needs_review"]) == 1
        assert len(act["manual_apply"]) == 1


def test_mark_user_matches_notified():
    mock_conn = MagicMock()
    mock_cur = MagicMock()
    mock_cur.rowcount = 3
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    with patch("db.queries.get_connection") as mock_get_conn:
        mock_get_conn.return_value.__enter__.return_value = mock_conn
        res = queries.mark_user_matches_notified(1, [10, 20, 30])
        assert res == 3
        mock_cur.execute.assert_called_once()
        sql, params = mock_cur.execute.call_args[0]
        assert "UPDATE user_job_matches" in sql
        assert params == (1, [10, 20, 30])


# ---------------------------------------------------------------------------
# jobs.notify: personalized HTML digest & isolation
# ---------------------------------------------------------------------------


def test_build_personalized_html_digest_standard_and_high_volume(monkeypatch):
    monkeypatch.setenv("PORTAL_URL", "https://app.example.com/matches")
    user = {"email": "alice@example.com"}

    # 1. Standard day: 3 roles (<= EMAIL_MAX_INLINE_JOBS)
    matches_standard = [
        {
            "title": "Junior Python Dev",
            "company_name": "PyCorp",
            "location": "London",
            "url": "https://pycorp.com/job/1",
            "compensation": "£45k",
            "ats_platform": "greenhouse",
        },
        {
            "title": "Backend Dev",
            "company_name": "Datadog",
            "location": "Paris",
            "url": "https://datadog.com/job/2",
            "compensation": "€60k",
            "ats_platform": "lever",
        },
    ]

    html_std = notify.build_personalized_html_digest(user, matches_standard)
    assert "alice@example.com" in html_std
    assert "2 new matching early-career roles" in html_std
    assert "PyCorp" in html_std
    assert "Datadog" in html_std
    assert "Apply &rarr;" in html_std
    assert "£45k" in html_std
    assert "via Greenhouse" in html_std
    # No bridge card on standard volume
    assert "more matching roles on your JobScanr portal" not in html_std

    # 2. High-volume day: 16 roles (> EMAIL_MAX_INLINE_JOBS = 4)
    companies = ["Revolut", "Spotify", "Datadog", "Cloudflare", "Amazon", "Monzo", "Wise", "Scale AI"]
    matches_high = [
        {
            "title": f"Software Engineer {i + 1}",
            "company_name": companies[i % len(companies)],
            "location": "London, UK",
            "url": f"https://example.com/job/{i + 1}",
            "compensation": "€60,000 / yr",
            "ats_platform": "greenhouse",
        }
        for i in range(16)
    ]

    html_hv = notify.build_personalized_html_digest(user, matches_high)
    assert "16 new matching early-career roles" in html_hv
    # Displays top 4 inline
    assert "Software Engineer 1" in html_hv
    assert "Software Engineer 4" in html_hv
    # Bridges the remaining 12 roles
    assert "+12 more matching roles on your JobScanr portal" in html_hv
    assert 'href="https://app.example.com/matches"' in html_hv  # not a dead "#" link
    assert "View all 16 matches on JobScanr &rarr;" in html_hv
    assert "Amazon" in html_hv
    assert "Monzo" in html_hv

    # 3. Zero-match day: Heartbeat telemetry
    html_empty = notify.build_personalized_html_digest(user, [], boards=3616)
    assert "All systems healthy — 3,616 company job boards checked" in html_empty
    assert "● Radar Active" in html_empty
    assert "3,616 / 3,616" in html_empty

    # Without a count (preview script), the copy drops the number instead of inventing one
    html_uncounted = notify.build_personalized_html_digest(user, [])
    assert "All systems healthy — company job boards checked" in html_uncounted
    assert "388" not in html_uncounted
    assert "0 errors" in html_empty


def test_send_user_digest_empty():
    user = {"email": "bob@example.com"}
    res = notify.send_user_digest(user, [], send_heartbeat=False)
    assert res is None


def test_send_user_digest_heartbeat():
    user = {"email": "bob@example.com"}
    with patch("jobs.notify._send_email", return_value="MSG-HEARTBEAT") as mock_send:
        res = notify.send_user_digest(user, [], send_heartbeat=True, boards=3616)
        assert res == "MSG-HEARTBEAT"
        mock_send.assert_called_once()
        subject = mock_send.call_args[1]["subject"]
        assert subject == "JobScanr: Radar Active (3,616 boards checked)"


def test_send_user_digest_subject_counts_matches_only():
    user = {"email": "bob@example.com"}
    job = {"title": "Working Student", "company_name": "Uncountable", "url": "https://x.test/1", "location": "Munich"}
    # With auto-apply on, the same match is also staged as a manual_apply application today
    activity = {"manual_apply": [dict(job, application_id=7)]}
    with patch("jobs.notify._send_email", return_value="MSG-1") as mock_send:
        notify.send_user_digest(user, [job], activity=activity)
    kwargs = mock_send.call_args[1]
    assert kwargs["subject"] == "JobScanr: Daily Radar (1 role matched)"
    assert "1 new matching early-career role" in kwargs["html_body"]

    activity["needs_review"] = [dict(job, application_id=8), dict(job, application_id=9)]
    with patch("jobs.notify._send_email", return_value="MSG-2") as mock_send:
        notify.send_user_digest(user, [job], activity=activity)
    assert mock_send.call_args[1]["subject"] == "JobScanr: Daily Radar (1 role matched · 2 actions required)"


# ---------------------------------------------------------------------------
# jobs.scrape_and_notify: pipeline staging logic
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_run_pipeline_multiuser_flow():
    mock_args = MagicMock()
    mock_args.profile = None
    mock_args.dry_run = False
    mock_args.failures_file = None
    mock_args.platforms = None
    mock_args.skip_platforms = None
    mock_args.no_email = False

    users = [
        {
            "id": 1,
            "email": "user1@example.com",
            "profile_filters": {
                "titles": ["software engineer"],
                "levels": ["junior"],
                "locations": ["remote"],
            },
            "auto_apply_mode": "approval_required",
        },
        {
            "id": 2,
            "email": "user2@example.com",
            "profile_filters": {
                "titles": ["backend engineer"],
                "levels": ["junior"],
                "locations": ["remote"],
            },
            "auto_apply_mode": "auto_submit",
        },
    ]

    scraped_jobs = [
        {
            "external_id": "ext-1",
            "title": "Junior Software Engineer",
            "company_id": 10,
            "company_name": "Greenhouse Co",
            "location": "Remote",
            "ats_platform": "greenhouse",
            "description": "Python developer role",
            "url": "https://jobs.greenhouse.io/1",
        },
        {
            "external_id": "ext-2",
            "title": "Junior Backend Engineer",
            "company_id": 20,
            "company_name": "Workday Co",
            "location": "Remote",
            "ats_platform": "workday",
            "description": "Backend services",
            "url": "https://workday.com/2",
        },
    ]

    with (
        patch("asyncio.sleep", new_callable=AsyncMock),
        patch("db.queries.get_all_companies", return_value=[{"id": 1, "name": "Co"}]),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff"),
        patch("jobs.scrape_and_notify.scrape_all", new_callable=AsyncMock) as mock_scrape,
        patch("db.queries.get_active_users", return_value=users),
        patch("db.queries.upsert_jobs") as mock_upsert,
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0) as mock_close,
        patch("db.queries.upsert_user_matches") as mock_upsert_matches,
        patch("db.queries.stage_user_applications") as mock_stage_apps,
        patch("jobs.notify.email_configured", return_value=True),
        patch("jobs.notify.send_user_digest", return_value="MSG-1"),
        patch("db.queries.mark_user_matches_notified") as mock_mark_notified,
        patch("db.queries.get_user_unnotified_matches", return_value=[{"id": 100}]),
        patch("db.queries.get_user_recent_application_activity", return_value={}),
    ):
        mock_scrape.return_value = (scraped_jobs, [])
        mock_upsert.return_value = [{"id": 100, "external_id": "ext-1", "company_id": 10}]

        # Set job IDs to simulate upsert return
        scraped_jobs[0]["id"] = 100
        scraped_jobs[1]["id"] = 200

        ret = await scrape_and_notify.run_pipeline(mock_args)
        assert ret == 0

        # Assert upsert user matches called for both users
        assert mock_upsert_matches.call_count == 2

        # Nothing can be submitted without the employer's key (#48): every platform is To Apply.
        assert mock_stage_apps.call_count == 2
        user1_stage_call = mock_stage_apps.call_args_list[0]
        assert user1_stage_call[0][0] == 1
        assert user1_stage_call[0][1][0]["status"] == "manual_apply"  # Greenhouse

        user2_stage_call = mock_stage_apps.call_args_list[1]
        assert user2_stage_call[0][0] == 2
        assert user2_stage_call[0][1][0]["status"] == "manual_apply"

        assert mock_mark_notified.call_count == 2
        mock_close.assert_called_once_with(days=30)


def test_digest_without_portal_url_lists_every_match_inline(monkeypatch):
    # Matches hidden behind a dead link are marked notified and never seen again.
    monkeypatch.delenv("PORTAL_URL", raising=False)
    matches = [
        {"title": f"Engineer {i}", "company_name": "Co", "location": "London", "url": f"https://x.test/{i}"}
        for i in range(10)
    ]
    html_out = notify.build_personalized_html_digest({"email": "a@example.com"}, matches)
    assert all(f"Engineer {i}" in html_out for i in range(10))
    assert "more matching roles on your JobScanr portal" not in html_out


def test_digest_activity_section_escapes_third_party_text():
    activity = {
        "submitted_today": [{"title": "<b>x</b>", "company_name": "A&B", "confirmation": "OK"}],
        "needs_review": [{"title": "<script>1</script>", "company_name": "Co", "url": "x' onclick='evil"}],
    }
    out = notify.build_personalized_html_digest({"email": "a@example.com"}, [], activity)
    assert "<script>" not in out and "<b>x</b>" not in out
    assert "onclick='evil" not in out


@pytest.mark.anyio
async def test_run_pipeline_one_bad_user_does_not_stop_the_others():
    mock_args = MagicMock()
    mock_args.profile = None
    mock_args.dry_run = False
    mock_args.failures_file = None
    mock_args.platforms = None
    mock_args.skip_platforms = None
    mock_args.no_email = False

    good = {"id": 1, "email": "good@example.com", "profile_filters": {"titles": ["software engineer"]}}
    # Missing keys fall back to the default profile; non-string items used to raise TypeError.
    broken = {"id": 2, "email": "broken@example.com", "profile_filters": {"titles": [123]}}
    # Users can write profile_filters with the public key: these used to crash the whole run before matching.
    not_a_dict = {"id": 3, "email": "list@example.com", "profile_filters": [1]}
    not_a_list = {"id": 4, "email": "int@example.com", "profile_filters": {"locations": 5, "eligible_regions": 5}}
    sends: list[str] = []

    def fake_send(user, unnotified, activity=None, boards=None):
        if user["id"] == 1:
            raise RuntimeError("SMTP rejected recipient")  # first user's address is bad
        sends.append(user["email"])
        return "MSG"

    job = {
        "external_id": "e1",
        "title": "Junior Software Engineer",
        "company_id": 10,
        "company_name": "Co",
        "location": "Remote",
        "ats_platform": "greenhouse",
        "description": "Python",
        "url": "https://x.test/1",
        "id": 100,
    }
    with (
        patch("asyncio.sleep", new_callable=AsyncMock),
        patch("db.queries.get_all_companies", return_value=[{"id": 1, "name": "Co"}]),
        patch("jobs.scrape_and_notify.scrape_all", new_callable=AsyncMock, return_value=([job], [])),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff"),
        patch("db.queries.get_active_users", return_value=[good, broken, not_a_dict, not_a_list]),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0),
        patch("db.queries.upsert_user_matches"),
        patch("db.queries.stage_user_applications"),
        patch("jobs.notify.email_configured", return_value=True),
        patch("jobs.notify.send_user_digest", side_effect=fake_send),
        patch("db.queries.mark_user_matches_notified") as mock_mark,
        patch("db.queries.get_user_unnotified_matches", return_value=[{"id": 100}]),
        patch("db.queries.get_user_recent_application_activity", return_value={}),
    ):
        assert await scrape_and_notify.run_pipeline(mock_args) == 0

    # user 2 onwards still got a digest after user 1's send failed
    assert sends == ["broken@example.com", "list@example.com", "int@example.com"]
    assert mock_mark.call_count == 3  # and the failed user's matches stay unnotified


def test_prefilter_multiuser_falls_back_to_default_for_incomplete_profile():
    job = {"title": "Junior Software Engineer", "location": "Remote"}
    users = [{"id": 1, "profile_filters": {}}, {"id": 2, "profile_filters": {"locations": ["remote"]}}]
    base = {"titles": ["software engineer"], "levels": ["junior"], "locations": ["remote"]}
    assert enrich.passes_prefilter_multiuser(job, users, base=base) is True  # used to KeyError on 'titles'


def test_enrich_jobs_without_profile_does_not_refilter(monkeypatch):
    # The pipeline already filtered across all users; a second filter with the default profile
    # would skip jobs that only another user's profile accepts.
    job = {
        "ats_platform": "ashby",
        "ats_identifier": "acme",
        "external_id": "1",
        "title": "Data Analyst",
        "location": "Oslo",
    }

    async def fake_fetch(job, client):
        return {"descriptionHtml": "<p>Hello</p>"}

    monkeypatch.setattr(enrich, "_fetch_detail", fake_fetch)
    import asyncio

    asyncio.run(enrich.enrich_jobs([job], client=None))
    assert job["description"] == "Hello"


@pytest.mark.anyio
@pytest.mark.parametrize("dry_run", [False, True])
async def test_pipeline_stages_every_platform_as_to_apply_skips_paused_users_and_closes_unlisted(dry_run):
    args = MagicMock(profile=None, dry_run=dry_run, failures_file=None, platforms=None, skip_platforms=None)
    args.no_email = True
    profile = {"titles": ["software engineer"], "levels": ["junior"], "locations": ["remote"]}
    users = [
        {"id": 1, "email": "a@example.com", "profile_filters": profile, "auto_apply_mode": "approval_required"},
        {"id": 2, "email": "p@example.com", "profile_filters": profile, "auto_apply_mode": "disabled"},
    ]
    jobs = [
        {
            "id": 100 + i,
            "external_id": f"e{i}",
            "title": "Junior Software Engineer",
            "company_id": 10 + i,
            "company_name": "Co",
            "location": "Remote",
            "ats_platform": platform,
            "description": "Python",
            "url": f"https://x.test/{i}",
        }
        for i, platform in enumerate(("greenhouse", "lever", "workday"))
    ]
    order: list[str] = []
    with (
        patch("asyncio.sleep", new_callable=AsyncMock),
        patch("db.queries.get_all_companies", return_value=[{"id": 1, "name": "Co"}]),
        patch("jobs.scrape_and_notify.scrape_all", new_callable=AsyncMock, return_value=(jobs, [])),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff"),
        patch("db.queries.get_active_users", return_value=users),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.touch_seen_jobs", side_effect=lambda seen: order.append(f"touch {len(seen)}") or 0),
        patch("db.queries.delete_stale_jobs", side_effect=lambda days: order.append("delete") or 0),
        patch("db.queries.close_unlisted_applications", side_effect=lambda days: order.append(f"close {days}") or 0),
        patch("db.queries.upsert_user_matches"),
        patch("db.queries.stage_user_applications") as mock_stage,
    ):
        assert await scrape_and_notify.run_pipeline(args) == 0

    if dry_run:
        assert order == [] and not mock_stage.called  # dry run writes nothing
        return
    # Every scraped job is marked seen before the 30-day cleanup, so a listed role is never closed as unlisted.
    assert order == ["touch 3", "delete", "close 30"]
    mock_stage.assert_called_once()  # the paused user gets no applications
    user_id, items = mock_stage.call_args[0]
    assert user_id == 1
    assert sorted(i["job_posting_id"] for i in items) == [100, 101, 102]
    assert {i["status"] for i in items} == {"manual_apply"}


def test_digest_never_invents_a_confirmation_id_for_an_application_the_user_marked():
    mock_conn = MagicMock()
    mock_cur = MagicMock()
    mock_cur.fetchall.side_effect = [[(7, "Role", "Corp", None, "2026-11-23T10:00:00Z")], [], []]
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    with patch("db.queries.get_connection") as mock_get_conn:
        mock_get_conn.return_value.__enter__.return_value = mock_conn
        act = queries.get_user_recent_application_activity(1)

    assert act["submitted_today"][0]["confirmation"] == "marked as applied by you"  # was "APP-7"


# ---------------------------------------------------------------------------
# Recipient addresses never reach the (public) Actions log
# ---------------------------------------------------------------------------

SYNTHETIC_EMAIL = "leak-canary-7f3a@example.invalid"


async def _run_digest(users, dry_run=False, profile=None, platforms=None, no_email=False, **patches):
    """Run the pipeline with one matching job and every DB call mocked; returns (exit code, mocks)."""
    args = MagicMock(profile=profile, dry_run=dry_run, failures_file=None, platforms=platforms, skip_platforms=None)
    args.no_email = no_email
    job = {
        "id": 100,
        "external_id": "e1",
        "title": "Junior Software Engineer",
        "company_id": 10,
        "company_name": "Co",
        "location": "Remote",
        "ats_platform": "greenhouse",
        "description": "Python",
        "url": "https://x.test/1",
    }
    mocks = {
        "asyncio.sleep": AsyncMock(),
        "db.queries.get_all_companies": MagicMock(return_value=[{"id": 1, "name": "Co"}]),
        "jobs.scrape_and_notify.scrape_all": AsyncMock(return_value=([job], [])),
        "db.queries.get_workday_board_states": MagicMock(return_value={}),
        "db.queries.get_workday_pod_backoff": MagicMock(return_value={}),
        "db.queries.save_workday_board_states": MagicMock(),
        "db.queries.save_workday_pod_backoff": MagicMock(),
        "db.queries.get_active_users": MagicMock(return_value=users),
        "db.queries.upsert_jobs": MagicMock(return_value=[]),
        "db.queries.touch_seen_jobs": MagicMock(return_value=0),
        "db.queries.delete_stale_jobs": MagicMock(return_value=0),
        "db.queries.close_unlisted_applications": MagicMock(return_value=0),
        "db.queries.upsert_user_matches": MagicMock(),
        "db.queries.stage_user_applications": MagicMock(),
        "db.queries.get_user_unnotified_matches": MagicMock(return_value=[{"id": 100}]),
        "db.queries.get_user_recent_application_activity": MagicMock(return_value={}),
        "db.queries.get_unnotified_jobs": MagicMock(return_value=[job]),
        "db.queries.mark_notified": MagicMock(),
        "db.queries.mark_user_matches_notified": MagicMock(),
        "jobs.notify.email_configured": MagicMock(return_value=True),
        **patches,
    }
    with contextlib.ExitStack() as stack:
        for target, mock in mocks.items():
            stack.enter_context(patch(target, mock))
        return await scrape_and_notify.run_pipeline(args), mocks


def _refused(addr):
    """What smtplib raises for a rejected recipient: its text names the address."""
    return smtplib.SMTPRecipientsRefused({addr: (550, f"5.1.1 <{addr}>: Recipient address rejected".encode())})


PROFILE = {"titles": ["software engineer"], "levels": ["junior"], "locations": ["remote"]}


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("make_error", "category"),
    [
        pytest.param(_refused, "SMTPRecipientsRefused", id="refused"),
        # What the per-operation SMTP timeout (#175) raises; the text here is synthetic, to prove it is never logged.
        pytest.param(lambda addr: TimeoutError(f"timed out talking to <{addr}>"), "TimeoutError", id="timeout"),
    ],
)
async def test_digest_logs_never_name_recipients_on_send_or_smtp_failure(caplog, make_error, category):
    caplog.set_level("INFO")
    users = [
        {"id": 1, "email": SYNTHETIC_EMAIL, "profile_filters": PROFILE},
        {"id": 2, "email": "ok-" + SYNTHETIC_EMAIL, "profile_filters": PROFILE},
    ]

    def send(user, unnotified, activity=None, boards=None):
        if user["id"] == 1:
            raise make_error(user["email"])
        return "MSG"

    code, mocks = await _run_digest(users, **{"jobs.notify.send_user_digest": MagicMock(side_effect=send)})

    assert code == 0
    assert SYNTHETIC_EMAIL not in caplog.text
    assert "timed out talking to" not in caplog.text
    assert f"Digest failed for user 1 ({category})" in caplog.text
    assert "Personalized digest sent to user 2 (1 new matches)" in caplog.text
    assert "Digests sent: 1." in caplog.text
    # The failed user's matches stay unnotified so the next run retries them.
    mocks["db.queries.mark_user_matches_notified"].assert_called_once_with(2, [100])


@pytest.mark.anyio
async def test_dry_run_logs_match_counts_without_recipients(caplog):
    caplog.set_level("INFO")
    users = [{"id": 7, "email": SYNTHETIC_EMAIL, "profile_filters": PROFILE}]

    code, _ = await _run_digest(users, dry_run=True)

    assert code == 0
    assert SYNTHETIC_EMAIL not in caplog.text
    assert "[dry-run] User 7 matches 1 job(s)." in caplog.text


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("error", "category"),
    [
        (_refused(SYNTHETIC_EMAIL), "SMTPRecipientsRefused"),
        (smtplib.SMTPDataError(554, f"rejected for <{SYNTHETIC_EMAIL}>".encode()), "SMTPDataError 554"),
    ],
)
async def test_fallback_digest_failure_is_logged_safely_and_retried(caplog, error, category):
    caplog.set_level("INFO")
    send = MagicMock(side_effect=error)

    # No DB users: the run falls back to the single DIGEST_EMAIL recipient.
    code, mocks = await _run_digest([], **{"jobs.notify.send_email_digest": send})

    assert code == 1  # the run still fails visibly, as the uncaught error made it before
    send.assert_called_once()
    assert SYNTHETIC_EMAIL not in caplog.text
    assert f"Email digest failed ({category}); jobs stay unnotified" in caplog.text
    mocks["db.queries.mark_notified"].assert_not_called()


# ---------------------------------------------------------------------------
# Active-user lookup failure (#174)
# ---------------------------------------------------------------------------

# Every call that scrapes, writes or sends: none may happen once the user lookup fails.
_SIDE_EFFECTS = (
    "db.queries.upsert_jobs",
    "db.queries.touch_seen_jobs",
    "db.queries.delete_stale_jobs",
    "db.queries.close_unlisted_applications",
    "db.queries.upsert_user_matches",
    "db.queries.stage_user_applications",
    "db.queries.save_workday_board_states",
    "db.queries.save_workday_pod_backoff",
    "db.queries.mark_notified",
    "db.queries.mark_user_matches_notified",
    "jobs.notify.send_user_digest",
    "jobs.notify.send_email_digest",
)


SYNTHETIC_WORKDAY = {
    "id": 20,
    "name": "Synthetic Workday Co",
    "ats_platform": "workday",
    "ats_identifier": "synthco|wd1|External",
    "career_url": "https://synthco.wd1.myworkdayjobs.com/External",
}


@pytest.mark.anyio
@pytest.mark.parametrize(
    "mode",
    [
        pytest.param({}, id="daily-digest"),
        # As workday.yml runs it, with a company that --platforms workday really selects.
        pytest.param({"platforms": "workday", "no_email": True}, id="workday-no-email"),
    ],
)
async def test_failed_user_lookup_aborts_before_scrape_without_leaking(caplog, mode):
    caplog.set_level("DEBUG")
    lookup = MagicMock(side_effect=RuntimeError(f"cannot read row for <{SYNTHETIC_EMAIL}>"))
    patches = {
        "db.queries.get_active_users": lookup,
        "jobs.notify.send_user_digest": MagicMock(),
        "jobs.notify.send_email_digest": MagicMock(),
    }
    if mode.get("platforms") == "workday":
        companies = [SYNTHETIC_WORKDAY]
        # Guards against a vacuous run: the Workday-only selection must keep this company.
        assert scrape_and_notify._select_platforms(companies, "workday", None) == companies
        patches["db.queries.get_all_companies"] = MagicMock(return_value=companies)

    code, mocks = await _run_digest([], **mode, **patches)

    assert code == 1
    lookup.assert_called_once()
    mocks["jobs.scrape_and_notify.scrape_all"].assert_not_called()
    # Workday board state and pod back-off are read only after the user lookup.
    mocks["db.queries.get_workday_board_states"].assert_not_called()
    mocks["db.queries.get_workday_pod_backoff"].assert_not_called()
    for target in _SIDE_EFFECTS:
        mocks[target].assert_not_called()
    assert "Could not load active users (RuntimeError); aborting before the scrape." in caplog.text
    assert SYNTHETIC_EMAIL not in caplog.text
    assert "falling back to profile.json" not in caplog.text
    # The type name only: no traceback, whose last line would repeat the error text.
    assert all(r.exc_info is None for r in caplog.records)


@pytest.mark.anyio
async def test_empty_user_lookup_still_sends_the_single_user_digest(caplog):
    caplog.set_level("INFO")
    send = MagicMock(return_value="MSG")

    code, mocks = await _run_digest([], **{"jobs.notify.send_email_digest": send})

    assert code == 0
    mocks["jobs.scrape_and_notify.scrape_all"].assert_awaited_once()
    send.assert_called_once()
    mocks["db.queries.mark_notified"].assert_called_once_with([100])
    assert "Could not load active users" not in caplog.text


@pytest.mark.anyio
async def test_explicit_profile_skips_the_user_lookup():
    # Raising if called proves the bypass: --profile never depends on the users table (it still needs the DB).
    lookup = MagicMock(side_effect=RuntimeError("must not be called"))
    load_profile = MagicMock(return_value=PROFILE)  # patched: the real one rewrites the global config.PROFILE
    send = MagicMock(return_value="MSG")

    code, mocks = await _run_digest(
        [],
        profile="custom-profile.json",
        **{
            "db.queries.get_active_users": lookup,
            "config.load_profile": load_profile,
            "jobs.notify.send_email_digest": send,
        },
    )

    assert code == 0
    lookup.assert_not_called()
    load_profile.assert_called_once_with("custom-profile.json")
    mocks["db.queries.get_all_companies"].assert_called_once()
    mocks["jobs.scrape_and_notify.scrape_all"].assert_awaited_once()
    send.assert_called_once()
