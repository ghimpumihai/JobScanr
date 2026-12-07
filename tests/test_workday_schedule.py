"""Workday scheduling and politeness: tiered schedule (A5), per-pod pacing (B6), persisted back-off (B9)."""

import asyncio
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from jobs import scrape_and_notify as sn
from scrapers import workday as workday_module
from scrapers.base import BaseClient, BlockedByChallenge, challenge_tracker
from scrapers.workday import WorkdayClient, is_hot

POD = "wd1.myworkdayjobs.com"


@pytest.fixture(autouse=True)
def _reset_tracker():
    challenge_tracker.reset()
    yield
    challenge_tracker.reset()


def _ago(days: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


def _company(cid: int, tenant: str) -> dict:
    return {"id": cid, "name": tenant, "ats_platform": "workday", "ats_identifier": f"{tenant}|wd1|Careers"}


def _cached(full_scan_days: float, candidate_days: float | None = None) -> dict:
    posting = {"jobPostingId": "R1", "title": "Software Engineer", "externalPath": "/job/X/SE_R1"}
    return {
        "queries": {json.dumps(["", {}]): {"total": 1, "first_ids": ["/job/X/SE_R1"], "postings": [posting]}},
        "full_scan_at": _ago(full_scan_days),
        "last_candidate_at": _ago(candidate_days) if candidate_days is not None else None,
    }


def _scrape(companies, states, handler):
    def client():
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    async def run():
        with patch.object(sn, "make_http_client", client), patch("asyncio.sleep", new_callable=AsyncMock):
            blocked: list = []
            jobs, failures = await sn.scrape_all(companies, blocked=blocked, workday_states=states)
            return jobs, failures, blocked

    return asyncio.run(run())


def _recording(response):
    hosts: list[str] = []

    def handler(request):
        hosts.append(request.url.host)
        return response(request)

    return handler, hosts


def _ok(request):
    return httpx.Response(200, json={"total": 1, "jobPostings": [{"jobPostingId": "R2", "externalPath": "/job/Y"}]})


def _challenge(request):
    return httpx.Response(429, headers={"cf-mitigated": "challenge"})


# A5: tiered schedule


def test_is_hot():
    assert is_hot({"last_candidate_at": _ago(1)})
    assert not is_hot({"last_candidate_at": _ago(29)})
    assert not is_hot({}) and not is_hot(None)


def test_cold_board_is_served_from_cache_hot_and_due_boards_are_scanned():
    states = {
        1: _cached(full_scan_days=1),  # cold, full scan not due -> cache, no request
        2: _cached(full_scan_days=1, candidate_days=3),  # hot -> scanned
        3: _cached(full_scan_days=8),  # cold but weekly full scan due -> scanned
        4: {},  # never scanned -> scanned
    }
    companies = [_company(1, "cold"), _company(2, "hot"), _company(3, "due"), _company(4, "new")]
    handler, hosts = _recording(_ok)
    jobs, failures, _ = _scrape(companies, states, handler)
    assert not failures
    assert {h.split(".")[0] for h in hosts} == {"hot", "due", "new"}
    assert {j["company_id"] for j in jobs} == {1, 2, 3, 4}
    assert next(j for j in jobs if j["company_id"] == 1)["external_id"] == "R1"


def test_blocked_board_falls_back_to_a_fresh_cache_only():
    states = {1: _cached(full_scan_days=1, candidate_days=1), 2: _cached(full_scan_days=31, candidate_days=1)}
    jobs, failures, blocked = _scrape([_company(1, "fresh"), _company(2, "old")], states, _challenge)
    assert not failures and len(blocked) == 2
    assert {j["company_id"] for j in jobs} == {1}


# B6: per-pod pacing


def test_request_starts_are_spaced_per_pod_not_across_pods():
    class _Http:
        async def request(self, method, url, **kw):
            return httpx.Response(200)

    async def run():
        with patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
            c = WorkdayClient(_Http())  # type: ignore[arg-type]
            for host in ("a.wd1", "b.wd1", "c.wd1", "a.wd5"):
                await c.request_with_retry("GET", f"https://{host}.myworkdayjobs.com/x")
            return [round(call.args[0]) for call in sleep.call_args_list]

    # wd1: 2nd request waits ~1 s, 3rd ~2 s (sleep is mocked, so the clock doesn't move); wd5 doesn't wait
    assert asyncio.run(run()) == [1, 2]


def test_blocked_pod_neither_waits_nor_counts_as_sent():
    challenge_tracker.block(POD)
    WorkdayClient.requests_sent = 0

    async def run():
        with patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
            with pytest.raises(BlockedByChallenge):
                await WorkdayClient(None).request_with_retry("GET", f"https://a.{POD}/x")  # type: ignore[arg-type]
            return sleep

    assert not asyncio.run(run()).called
    assert WorkdayClient.requests_sent == 0


# B9: persisted back-off


class _Client(BaseClient):
    async def get_jobs(self, ats_identifier):  # pragma: no cover - not used
        return []


def test_primed_pod_is_blocked_by_a_single_challenge():
    challenge_tracker.prime(POD)
    calls = []

    def handler(request):
        calls.append(1)
        return _challenge(request)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            for _ in range(3):
                with pytest.raises(BlockedByChallenge):
                    await _Client(http).request_with_retry("GET", f"https://a.{POD}/x")

    asyncio.run(run())
    assert len(calls) == 1 and challenge_tracker.is_blocked(POD)


def test_plan_backoff_is_flat_and_clears():
    now = datetime.now(timezone.utc)
    up, down = sn._plan_backoff({}, {POD, "boards.greenhouse.io"}, set(), now)
    one_day = {POD: {"until": now + timedelta(days=1), "days": 1}}
    assert up == one_day and not down  # non-Workday hosts ignored

    up, _ = sn._plan_backoff({POD: {"until": now, "days": 4}}, {POD}, set(), now)
    assert up == one_day  # a challenged probe doesn't wait longer

    up, down = sn._plan_backoff({POD: {"until": now, "days": 4}}, set(), {POD}, now)
    assert not up and down == {POD}  # the probe got through


def test_aborted_run_still_saves_pod_backoff():
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    args = SimpleNamespace(
        profile=None, dry_run=False, failures_file=None, platforms=None, skip_platforms=None, no_email=False
    )
    companies = [_company(i, f"c{i}") for i in range(12)]

    async def scrape(cs, failure_details=None, blocked=None, workday_states=None, countries=None):
        challenge_tracker.prime(POD)
        challenge_tracker.record_block(POD)  # the pod blocked us during the scan
        blocked.append(cs[0])
        return [], [f"c{i} (workday): 422" for i in range(3)]  # 3 failures out of 11 attempted -> abort

    save = MagicMock()
    with (
        patch("db.queries.get_all_companies", return_value=companies),
        patch("db.queries.get_active_users", return_value=[]),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff", save),
        patch.object(sn, "scrape_all", scrape),
    ):
        assert asyncio.run(sn.run_pipeline(args)) == 1
    upserts, _ = save.call_args.args
    assert upserts[POD]["days"] == 1


def test_small_pod_that_only_challenged_is_backed_off_and_tiny_samples_dont_abort():
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    args = SimpleNamespace(
        profile=None, dry_run=False, failures_file=None, platforms=None, skip_platforms=None, no_email=False
    )
    small = "wd12.myworkdayjobs.com"

    async def scrape(cs, failure_details=None, blocked=None, workday_states=None, countries=None):
        challenge_tracker.record_block(small)  # one challenge, far below the consecutive limit
        blocked.append(cs[0])
        return [], ["b (workday): 422"]  # 1 failure out of 1 attempted: too few to judge

    save = MagicMock()
    with (
        patch("db.queries.get_all_companies", return_value=[_company(1, "a"), _company(2, "b")]),
        patch("db.queries.get_active_users", return_value=[]),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff", save),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0),
        patch("jobs.notify.email_configured", return_value=False),
        patch.object(sn, "scrape_all", scrape),
    ):
        sn_ret = asyncio.run(sn.run_pipeline(args))
    assert sn_ret == 1  # only because no mail channel is configured in this test, not the failure-rate abort
    upserts, _ = save.call_args.args
    assert small in upserts


def test_queued_requests_skip_their_slot_once_the_pod_is_blocked():
    """Production run: 683 wd1 boards queued at the start each waited out a 1 s slot after wd1 was blocked."""
    sent = []

    async def handler(request):
        sent.append(1)
        await asyncio.sleep(0.01)  # a real network yields, so the other requests are already queued
        return _challenge(request)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            c = WorkdayClient(http)
            return await asyncio.gather(
                *(c.request_with_retry("GET", f"https://t{i}.{POD}/x") for i in range(20)), return_exceptions=True
            )

    challenge_tracker.prime(POD)  # the first challenge blocks the pod
    WorkdayClient.requests_sent = 0
    loop = asyncio.new_event_loop()
    try:
        with patch.object(workday_module, "POD_INTERVAL", 0.05):
            t0 = loop.time()
            results = loop.run_until_complete(run())
            elapsed = loop.time() - t0
    finally:
        loop.close()
    assert all(isinstance(r, BlockedByChallenge) for r in results)
    assert len(sent) == 1 and WorkdayClient.requests_sent == 1
    assert elapsed < 0.5  # 19 queued slots of 0.05 s would take ~0.95 s


# B7: Workday in its own workflow


def test_select_platforms():
    cs = [{"ats_platform": "workday"}, {"ats_platform": "lever"}, {"ats_platform": "ashby"}]
    assert sn._select_platforms(cs, "workday", None) == [cs[0]]
    assert sn._select_platforms(cs, None, "workday") == cs[1:]
    assert sn._select_platforms(cs, "workday, lever", "lever") == [cs[0]]
    assert sn._select_platforms(cs, None, None) == cs


def _args(**kw):
    from types import SimpleNamespace

    base = dict(profile=None, dry_run=False, failures_file=None, platforms=None, skip_platforms=None, no_email=False)
    return SimpleNamespace(**{**base, **kw})


def _run_pipeline(args, unnotified):
    from unittest.mock import MagicMock

    send = MagicMock(return_value="MSG")
    mark = MagicMock()
    with (
        patch("db.queries.get_all_companies", return_value=[]),
        patch("db.queries.get_active_users", return_value=[]),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff"),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0),
        patch("db.queries.get_unnotified_jobs", return_value=unnotified),
        patch("db.queries.mark_notified", mark),
        patch("jobs.notify.email_configured", return_value=True),
        patch("jobs.notify.send_email_digest", send),
    ):
        ret = asyncio.run(sn.run_pipeline(args))
    return ret, send, mark


def test_digest_sends_jobs_stored_by_earlier_runs():
    stored = [{"id": 7, "title": "SE Intern", "company_name": "Acme"}]
    ret, send, mark = _run_pipeline(_args(skip_platforms="workday"), stored)
    assert ret == 0
    send.assert_called_once_with(stored)
    mark.assert_called_once_with([7])


def test_run_that_skips_workday_never_touches_workday_state():
    """A digest used to re-save every cached board from its own stale snapshot."""
    from unittest.mock import MagicMock

    load, save = MagicMock(return_value={1: {"queries": {"k": {}}}}), MagicMock()
    companies = [_company(1, "wd"), {"id": 2, "name": "gh", "ats_platform": "greenhouse", "ats_identifier": "gh"}]

    async def scrape(cs, **kw):
        return [], []

    def run(args):
        with (
            patch("db.queries.get_all_companies", return_value=companies),
            patch("db.queries.get_active_users", return_value=[]),
            patch("db.queries.get_workday_board_states", load),
            patch("db.queries.get_workday_pod_backoff", return_value={}),
            patch("db.queries.save_workday_board_states", save),
            patch("db.queries.save_workday_pod_backoff"),
            patch("db.queries.upsert_jobs", return_value=[]),
            patch("db.queries.delete_stale_jobs", return_value=0),
            patch("db.queries.touch_seen_jobs", return_value=0),
            patch("db.queries.close_unlisted_applications", return_value=0),
            patch("db.queries.get_unnotified_jobs", return_value=[]),
            patch("jobs.notify.email_configured", return_value=True),
            patch.object(sn, "scrape_all", scrape),
        ):
            assert asyncio.run(sn.run_pipeline(args)) == 0

    run(_args(skip_platforms="workday"))
    assert not load.called and save.call_args.args[0] == {}  # nothing to write

    run(_args(platforms="workday", no_email=True))
    assert load.called and set(save.call_args.args[0]) == {1}


def _run_after_board_read(read, aborted: bool):
    """run_pipeline where the board-state read is `read` and the scan fills in state for board 0.

    `aborted` makes 3 of 11 attempted boards fail, which trips the failure-rate abort; otherwise the run completes.
    Either way a pod challenged us, so there is back-off to save.
    """
    from unittest.mock import MagicMock

    save_states, save_backoff = MagicMock(), MagicMock()

    async def scrape(cs, failure_details=None, blocked=None, workday_states=None, countries=None):
        workday_states[0] = _cached(full_scan_days=0)  # the scan of board 0 recorded what it found
        challenge_tracker.prime(POD)
        challenge_tracker.record_block(POD)
        blocked.append(cs[0])
        return [], [f"c{i} (workday): 422" for i in range(3 if aborted else 0)]

    with (
        patch("db.queries.get_all_companies", return_value=[_company(i, f"c{i}") for i in range(12)]),
        patch("db.queries.get_active_users", return_value=[]),
        patch("db.queries.get_workday_board_states", read),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states", save_states),
        patch("db.queries.save_workday_pod_backoff", save_backoff),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0),
        patch.object(sn, "scrape_all", scrape),
    ):
        ret = asyncio.run(sn.run_pipeline(_args(no_email=True)))
    assert read.called and ret == (1 if aborted else 0)
    return save_states, save_backoff


@pytest.mark.parametrize("aborted", [False, True], ids=["completed", "aborted"])
def test_unreadable_board_state_is_not_overwritten_but_pod_backoff_is_saved(aborted):
    """#197: a failed read scans without the cache; saving that scan's partial state would replace the stored rows."""
    from unittest.mock import MagicMock

    read = MagicMock(side_effect=RuntimeError("could not read workday_board_state"))
    save_states, save_backoff = _run_after_board_read(read, aborted)
    save_states.assert_not_called()  # the stored rows are kept as they were
    save_backoff.assert_called_once()
    upserts, _ = save_backoff.call_args.args
    assert POD in upserts  # the challenge this run saw is still recorded


@pytest.mark.parametrize("aborted", [False, True], ids=["completed", "aborted"])
def test_empty_board_state_read_still_saves_scanned_boards(aborted):
    """A read that worked but found no rows (a fresh schema) is not a failure: the scan's state is saved."""
    from unittest.mock import MagicMock

    save_states, save_backoff = _run_after_board_read(MagicMock(return_value={}), aborted)
    save_states.assert_called_once()
    assert set(save_states.call_args.args[0]) == {0}
    save_backoff.assert_called_once()


def test_boards_are_scanned_in_a_shuffled_order():
    """CI only ever tried the same 5 of wd1's 683 boards: the order was fixed and the pod is dropped after 5."""
    seen: list = []

    async def scrape(cs, **kw):
        seen.extend(c["id"] for c in cs)
        return [], []

    with (
        patch("db.queries.get_all_companies", return_value=[_company(i, f"t{i}") for i in range(4)]),
        patch("db.queries.get_active_users", return_value=[]),
        patch("db.queries.get_workday_board_states", return_value={}),
        patch("db.queries.get_workday_pod_backoff", return_value={}),
        patch("db.queries.save_workday_board_states"),
        patch("db.queries.save_workday_pod_backoff"),
        patch("db.queries.upsert_jobs", return_value=[]),
        patch("db.queries.delete_stale_jobs", return_value=0),
        patch("db.queries.touch_seen_jobs", return_value=0),
        patch("db.queries.close_unlisted_applications", return_value=0),
        patch.object(sn, "scrape_all", scrape),
        patch("random.shuffle", side_effect=lambda xs: xs.reverse()),
    ):
        assert asyncio.run(sn.run_pipeline(_args(no_email=True))) == 0
    assert seen == [3, 2, 1, 0]


def test_no_email_stores_but_sends_nothing():
    ret, send, mark = _run_pipeline(_args(platforms="workday", no_email=True), [{"id": 7}])
    assert ret == 0 and not send.called and not mark.called
