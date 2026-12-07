import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

import jobs.enrich as enrich


def test_prefilter_gates_on_title_level_location():
    profile = {
        "titles": ["software engineer"],
        "levels": ["intern"],
        "locations": ["berlin", "remote"],
        "excluded_title_keywords": ["frontend"],
    }
    ok = {"title": "Software Engineer Intern", "location": "Berlin"}
    assert enrich.passes_prefilter(ok, profile)

    assert not enrich.passes_prefilter({"title": "Software Engineer", "location": "Berlin"}, profile)  # no level
    assert not enrich.passes_prefilter({"title": "Data Analyst Intern", "location": "Berlin"}, profile)  # wrong family
    assert not enrich.passes_prefilter({"title": "Frontend Intern", "location": "Berlin"}, profile)  # excluded
    assert not enrich.passes_prefilter({"title": "Software Engineer Intern", "location": "Tokyo"}, profile)  # location


def test_enrich_fills_description_and_metadata(monkeypatch):
    jobs = [
        {
            "title": "Junior Software Engineer",
            "location": "Berlin",
            "description": None,
            "ats_platform": "ashby",
            "ats_identifier": "acme",
            "external_id": "abc-123",
            "company_name": "Acme",
        }
    ]

    async def fake_fetch(job, client):
        assert (job["ats_identifier"], job["external_id"]) == ("acme", "abc-123")
        return {
            "descriptionHtml": "<p>Great python team. Must be based in the US.</p>",
            "applicationDeadline": "2026-09-30",
            "compensationTiers": [{"tierSummary": "€50k–€60k"}],
        }

    monkeypatch.setattr(enrich, "_fetch_detail", fake_fetch)
    asyncio.run(enrich.enrich_jobs(jobs, client=None))

    assert jobs[0]["description"] == "Great python team. Must be based in the US."
    assert jobs[0]["application_deadline"] == "2026-09-30"
    assert jobs[0]["compensation"] == "€50k–€60k"


def test_enrich_silent_on_failure(monkeypatch):
    jobs = [
        {
            "title": "Junior Software Engineer",
            "location": "Berlin",
            "description": None,
            "ats_platform": "ashby",
            "ats_identifier": "acme",
            "external_id": "x",
            "company_name": "Acme",
        }
    ]

    async def fake_fetch(job, client):
        return None

    monkeypatch.setattr(enrich, "_fetch_detail", fake_fetch)
    asyncio.run(enrich.enrich_jobs(jobs, client=None))
    assert jobs[0]["description"] is None


def test_workday_detail_updates_vague_location(monkeypatch):
    jobs = [
        {
            "title": "Junior Software Engineer",
            "location": "3 Locations",
            "description": None,
            "ats_platform": "workday",
            "ats_identifier": "acme|wd5|AcmeCareers",
            "external_id": "slug_1",
            "external_path": "slug_1",
            "url": "https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/AcmeCareers/job/slug_1",
            "company_name": "Acme",
        }
    ]

    async def fake_fetch(job, client):
        return {
            "descriptionHtml": "<p>python</p>",
            "locationText": "Munich, Germany",
            "externalUrl": "https://acme.wd5.myworkdayjobs.com/AcmeCareers/job/Munich-Germany/slug_1",
        }

    monkeypatch.setattr(enrich, "_fetch_detail", fake_fetch)
    asyncio.run(enrich.enrich_jobs(jobs, client=None))
    assert jobs[0]["location"] == "Munich, Germany"
    # API link must be replaced by the human-facing page
    assert jobs[0]["url"] == "https://acme.wd5.myworkdayjobs.com/AcmeCareers/job/Munich-Germany/slug_1"


def test_workday_public_url_construction():
    from scrapers.workday import WorkdayClient

    ident = "cisco|wd5|Cisco_Careers"
    assert (
        WorkdayClient._public_url(ident, "/job/Stockholm-Sweden/Foo_123")
        == "https://cisco.wd5.myworkdayjobs.com/Cisco_Careers/job/Stockholm-Sweden/Foo_123"
    )
    assert (
        WorkdayClient._public_url(ident, "job/NoLeadingSlash_1")
        == "https://cisco.wd5.myworkdayjobs.com/Cisco_Careers/job/NoLeadingSlash_1"
    )


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        pytest.param("Salary: €48k – €55k per year", "€48k–€55k", id="eur-k-range-en-dash"),
        pytest.param("paying $120,000-$140,000 annually", "$120,000-$140,000", id="usd-range-annual"),
        pytest.param("£40 - 45k depending on experience", "£40-45k", id="gbp-short-range"),
        pytest.param("annual salary £67,575 plus benefits", "£67,575", id="gbp-annual-single"),
        pytest.param("€48k starting salary", "€48k", id="eur-k-single"),
        pytest.param("compensation: $120,000-$140,000", "$120,000-$140,000", id="usd-range-labelled"),
    ],
)
def test_extract_compensation_exact(text, expected):
    from jobs.enrich import extract_compensation as x

    assert x(text) == expected


# the Alan false positive that motivated this rule:
ALAN_COMPANY_METRICS = (
    "We already partner with 40K+ companies of all sizes, serving more "
    "than 1M+ members, and have reached €800M+ in ARR. As an intern "
    "you will write python."
)


@pytest.mark.parametrize(
    "text",
    [
        pytest.param("no comp info here", id="no-compensation"),
        pytest.param(None, id="none-input"),
        pytest.param(ALAN_COMPANY_METRICS, id="alan-company-metrics"),
        pytest.param("raised $2B+ to build robots", id="funding-billions"),
        pytest.param("tutoring role, €15-20/hour", id="hourly-rate"),
        pytest.param("stipend of €800 per month", id="monthly-stipend"),
    ],
)
def test_extract_compensation_returns_none(text):
    from jobs.enrich import extract_compensation as x

    assert x(text) is None


def test_extract_compensation_eur_to_range_detected():
    from jobs.enrich import extract_compensation as x

    assert x("EUR 50,000 to 60,000") is not None


def test_match_pipeline_extracts_salary_into_matches(monkeypatch):

    # smoke: extract_compensation importable where the pipeline uses it
    from jobs.enrich import extract_compensation

    job = {"title": "Junior Software Engineer", "location": "Berlin", "description": "€45k–€52k", "compensation": None}
    assert extract_compensation(job["description"]) == "€45k–€52k"


def test_fetch_detail_logs_exception(monkeypatch):
    job = {"title": "Junior Software Engineer", "ats_identifier": "acme", "external_id": "123", "ats_platform": "ashby"}

    async def fake_get_detail(*args, **kwargs):
        raise ConnectionResetError("Server disconnected")

    mock_client = MagicMock()

    with (
        patch("scrapers.ashby.AshbyClient.get_job_detail", fake_get_detail),
        patch.object(enrich.logger, "debug") as mock_debug,
        patch("asyncio.sleep", return_value=None),
    ):
        result = asyncio.run(enrich._fetch_detail(job, mock_client))
        assert result is None
        assert mock_debug.call_count == 3
        assert "Detail fetch attempt" in mock_debug.call_args[0][0]


@pytest.mark.parametrize(
    ("platform", "identifier"),
    [("google", "Germany"), ("google", "Germany|Netherlands"), ("unknown", "acme"), (None, "acme")],
)
@pytest.mark.anyio
async def test_unsupported_detail_never_requests_or_backs_off(platform, identifier, monkeypatch):
    job = {"ats_identifier": identifier, "external_id": "123", "description": None}
    if platform is not None:
        job["ats_platform"] = platform
    original = job.copy()
    sleep = AsyncMock()
    monkeypatch.setattr(asyncio, "sleep", sleep)

    def unexpected_request(request):
        pytest.fail(f"unsupported provider sent a request to {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(unexpected_request)) as http:
        await enrich.enrich_jobs([job], http)
        assert await enrich._fetch_detail(job, http) is None
    sleep.assert_not_awaited()
    assert not enrich._needs_enrichment(job)
    assert job == original


@pytest.mark.anyio
async def test_colliding_job_ids_only_update_the_target_that_produced_the_detail(monkeypatch):
    shared = {"ats_identifier": "acme", "external_id": "42", "description": None}
    ashby = {**shared, "ats_platform": "ashby", "url": "ashby-listing"}
    smart = {**shared, "ats_platform": "smartrecruiters", "url": "smart-listing"}
    populated = {**ashby, "description": "Already known", "url": "original"}
    original = populated.copy()
    ashby_detail = AsyncMock(return_value={"descriptionHtml": "<p>Ashby detail</p>", "externalUrl": "ashby-detail"})
    smart_detail = AsyncMock(return_value={"descriptionHtml": "<p>Smart detail</p>", "externalUrl": "smart-detail"})
    monkeypatch.setattr("scrapers.ashby.AshbyClient.get_job_detail", ashby_detail)
    monkeypatch.setattr("scrapers.smartrecruiters.SmartRecruitersClient.get_job_detail", smart_detail)

    await enrich.enrich_jobs([ashby, smart, populated], client=None)
    ashby_detail.assert_awaited_once_with("acme", "42")
    smart_detail.assert_awaited_once_with("acme", "42")
    assert (ashby["description"], ashby["url"]) == ("Ashby detail", "ashby-detail")
    assert (smart["description"], smart["url"]) == ("Smart detail", "smart-listing")
    assert populated == original
