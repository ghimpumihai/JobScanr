import httpx
import pytest

from scrapers.smartrecruiters import SmartRecruitersClient, _format_location

SAMPLE_POSTINGS_PAGE1 = {
    "totalFound": 2,
    "limit": 1,
    "offset": 0,
    "content": [
        {
            "id": "1001",
            "name": "Junior Software Engineer",
            "department": {"label": "Core Engineering"},
            "location": {
                "city": "Cluj-Napoca",
                "country": "ro",
                "remote": False,
                "fullLocation": "Cluj-Napoca, Romania",
            },
        }
    ],
}

SAMPLE_POSTINGS_PAGE2 = {
    "totalFound": 2,
    "limit": 1,
    "offset": 1,
    "content": [
        {
            "id": "1002",
            "name": "Frontend Developer",
            "department": {"label": "Web"},
            "location": {
                "city": "Employees can work remotely",
                "country": "ro",
                "remote": True,
                "fullLocation": "Remote, Romania",
            },
        }
    ],
}

SAMPLE_DETAIL = {
    "id": "1001",
    "name": "Junior Software Engineer",
    "postingUrl": "https://jobs.smartrecruiters.com/TestCo/1001-junior-software-engineer",
    "jobAd": {
        "sections": {
            "companyDescription": {"text": "<p>About TestCo</p>"},
            "jobDescription": {"text": "<p>We are hiring a junior SWE.</p>"},
            "qualifications": {"text": "<ul><li>Python</li><li>SQL</li></ul>"},
        }
    },
}


def test_format_location():
    loc1 = {"city": "Cluj-Napoca", "country": "ro", "remote": False}
    assert _format_location(loc1) == "Cluj-Napoca, RO"

    loc2 = {"city": "Employees can work remotely", "country": "ro", "remote": True}
    assert _format_location(loc2) == "RO, Remote"

    assert _format_location({}) is None
    assert _format_location(None) is None


@pytest.mark.anyio
async def test_smartrecruiters_get_jobs_pagination():
    def handler(request: httpx.Request) -> httpx.Response:
        url_str = str(request.url)
        if "offset=1" in url_str:
            return httpx.Response(200, json=SAMPLE_POSTINGS_PAGE2)
        return httpx.Response(200, json=SAMPLE_POSTINGS_PAGE1)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = SmartRecruitersClient(http)
        jobs = await client.get_jobs("testco")

        assert len(jobs) == 2
        assert jobs[0]["external_id"] == "1001"
        assert jobs[0]["title"] == "Junior Software Engineer"
        assert jobs[0]["location"] == "Cluj-Napoca, RO"
        assert jobs[0]["department"] == "Core Engineering"
        assert jobs[0]["url"] == "https://jobs.smartrecruiters.com/testco/1001"
        assert jobs[0]["description"] is None

        assert jobs[1]["external_id"] == "1002"
        assert jobs[1]["title"] == "Frontend Developer"


@pytest.mark.anyio
async def test_smartrecruiters_get_job_detail():
    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://api.smartrecruiters.com/v1/companies/testco/postings/1001"
        return httpx.Response(200, json=SAMPLE_DETAIL)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = SmartRecruitersClient(http)
        detail = await client.get_job_detail("testco", "1001")

        assert detail is not None
        assert "About TestCo" in detail["descriptionHtml"]
        assert "We are hiring a junior SWE." in detail["descriptionHtml"]
        assert "Python" in detail["descriptionHtml"]
        assert detail["externalUrl"] == "https://jobs.smartrecruiters.com/TestCo/1001-junior-software-engineer"


@pytest.mark.anyio
async def test_smartrecruiters_get_jobs_stops_at_the_page_cap():
    """An API that always claims more postings must not hold a scrape worker forever."""
    from scrapers import smartrecruiters

    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"totalFound": 10**9, "content": [{"id": str(len(requests)), "name": "Dev"}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        jobs = await SmartRecruitersClient(http).get_jobs("endless")
    assert len(requests) == smartrecruiters.MAX_PAGES == len(jobs)


@pytest.mark.anyio
async def test_board_listing_enriched_before_profile_match_without_changing_url():
    from jobs.enrich import enrich_jobs
    from jobs.match import matches_profile
    from jobs.scrape_and_notify import fetch_company

    company = {"id": 1, "name": "TestCo", "ats_platform": "smartrecruiters", "ats_identifier": "testco"}
    profile = {"titles": ["software engineer"], "levels": ["junior"], "locations": ["cluj"]}
    listing_path = "/v1/companies/testco/postings"
    detail_path = f"{listing_path}/1001"
    seen = []

    def handler(request):
        path = request.url.path
        seen.append((request.method, path))
        if path == listing_path:
            return httpx.Response(200, json={**SAMPLE_POSTINGS_PAGE1, "totalFound": 1})
        if path == detail_path:
            return httpx.Response(
                200,
                json={
                    "postingUrl": "https://jobs.smartrecruiters.com/testco/1001-slug",
                    "jobAd": {"sections": {"qualifications": {"text": "<p>Requires 5+ years of experience.</p>"}}},
                },
            )
        pytest.fail(f"unexpected detail request: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        [job] = await fetch_company(http, company)
        assert matches_profile(job, profile)
        await enrich_jobs([job], http, profile)
    assert seen == [("GET", listing_path), ("GET", detail_path)]
    assert job["description"] == "Requires 5+ years of experience."
    assert job["url"] == "https://jobs.smartrecruiters.com/testco/1001"
    assert not matches_profile(job, profile)
