from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from scripts.ai_fixer import (
    analyze_with_groq,
    detect_unsupported_ats_in_results,
    extract_ats_candidates_from_results,
    is_plausible_candidate,
    is_vendor_self_board,
    triage_company_with_ai,
)
from scripts.scan_and_fix_links import remove_companies_from_seed


def test_extract_ats_candidates_from_results():
    results = [
        {"href": "https://jobs.lever.co/spotify/", "body": "Open roles at Spotify"},
        {"href": "https://jobs.ashbyhq.com/consensys", "body": "ConsenSys careers"},
        {"href": "https://job-boards.greenhouse.io/adahealth", "body": "Ada Health jobs"},
        {"href": "https://adobe.wd5.myworkdayjobs.com/external_experienced", "body": "Adobe careers"},
        {"href": "https://careers.smartrecruiters.com/foo", "body": "Foo jobs"},
    ]
    candidates = extract_ats_candidates_from_results(results)
    assert ("lever", "spotify", "https://jobs.lever.co/spotify/") in candidates
    assert ("ashby", "consensys", "https://jobs.ashbyhq.com/consensys") in candidates
    assert ("greenhouse", "adahealth", "https://job-boards.greenhouse.io/adahealth") in candidates
    assert (
        "workday",
        "adobe|wd5|external_experienced",
        "https://adobe.wd5.myworkdayjobs.com/external_experienced",
    ) in candidates
    assert ("smartrecruiters", "foo", "https://careers.smartrecruiters.com/foo") in candidates


def test_detect_unsupported_ats_in_results():
    results = [
        {"href": "https://company.personio.de/jobs", "body": "Apply via Personio"},
    ]
    assert detect_unsupported_ats_in_results(results) == "personio"

    clean_results = [
        {"href": "https://company.com/about", "body": "About us"},
    ]
    assert detect_unsupported_ats_in_results(clean_results) is None


@pytest.mark.anyio
async def test_analyze_with_groq():
    fake_resp = MagicMock()
    fake_resp.status_code = 200
    fake_resp.json.return_value = {
        "choices": [
            {
                "message": {
                    "content": '{"supported_ats_found": true, "platform": "ashby", "identifier": "consensys", "career_url": "https://jobs.ashbyhq.com/consensys", "reason": "verified"}'
                }
            }
        ]
    }

    mock_client = AsyncMock()
    mock_client.post.return_value = fake_resp
    mock_client.__aenter__.return_value = mock_client
    mock_client.__aexit__.return_value = None

    with patch("httpx.AsyncClient", return_value=mock_client):
        parsed = await analyze_with_groq("ConsenSys", [], groq_api_key="fake-key")
        assert parsed is not None
        assert parsed["supported_ats_found"] is True
        assert parsed["platform"] == "ashby"
        assert parsed["identifier"] == "consensys"


@pytest.mark.anyio
async def test_triage_company_with_ai_recovers_live_feed():
    client = AsyncMock()
    company = {
        "company_name": "Acme",
        "ats_platform": "greenhouse",
        "ats_identifier": "acme-old",
        "career_url": "https://boards.greenhouse.io/acme-old",
    }

    fake_search = [{"title": "Acme Careers", "href": "https://jobs.ashbyhq.com/acme", "body": "Jobs at Acme"}]

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=fake_search):
        with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(True, "10 jobs"))):
            res = await triage_company_with_ai(client, company)
            assert res["status"] == "recovered_by_ai"
            assert res["new_platform"] == "ashby"
            assert res["new_ident"] == "acme"
            assert "10 jobs" in res["verification_detail"]


@pytest.mark.anyio
async def test_triage_company_with_ai_rejects_hallucination():
    client = AsyncMock()
    company = {
        "company_name": "GhostCorp",
        "ats_platform": "lever",
        "ats_identifier": "ghostcorp",
    }

    fake_search = []
    fake_groq = {
        "supported_ats_found": True,
        "platform": "lever",
        "identifier": "ghostcorp-fake",
        "reason": "hallucinated guess",
    }

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=fake_search):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=fake_groq)):
            # verify_ats fails for the fake identifier
            with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(False, "404 Not Found"))):
                res = await triage_company_with_ai(client, company)
                assert res["status"] != "recovered_by_ai"


@pytest.mark.anyio
async def test_triage_company_with_ai_marks_unsupported_for_removal():
    client = AsyncMock()
    company = {
        "company_name": "PersonioUserCorp",
        "ats_platform": "greenhouse",
        "ats_identifier": "personiouser",
    }

    fake_search = [
        {"title": "Jobs at PersonioUserCorp", "href": "https://personiousercorp.personio.de", "body": "Personio jobs"}
    ]
    fake_groq = {
        "supported_ats_found": False,
        "unsupported_ats": "personio",
        "reason": "Company uses Personio careers site",
    }

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=fake_search):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=fake_groq)):
            with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(False, "404"))):
                res = await triage_company_with_ai(client, company)
                assert res["status"] == "remove"
                assert "personio" in res["reason"].lower()


def test_remove_companies_from_seed():
    companies = [
        {"company_name": "KeepMe", "ats_platform": "ashby", "ats_identifier": "keep"},
        {"company_name": "DropMe", "ats_platform": "greenhouse", "ats_identifier": "drop"},
    ]
    to_remove = [{"company_name": "DropMe", "old_platform": "greenhouse", "old_ident": "drop"}]
    filtered, count = remove_companies_from_seed(companies, to_remove)
    assert count == 1
    assert len(filtered) == 1
    assert filtered[0]["company_name"] == "KeepMe"


def test_is_vendor_self_board():
    # Non-vendor company should not match vendor board
    assert is_vendor_self_board("Egra", "workday", "workday|wd5|Workday") is True
    assert is_vendor_self_board("Acme", "greenhouse", "greenhouse") is True
    assert is_vendor_self_board("Acme", "lever", "lever") is True
    assert is_vendor_self_board("Acme", "ashby", "ashbyhq") is True

    # Vendor itself SHOULD match its own board without being flagged as third-party self-board
    assert is_vendor_self_board("Workday", "workday", "workday|wd5|Workday") is False
    assert is_vendor_self_board("Greenhouse Software", "greenhouse", "greenhouse-software") is False
    assert is_vendor_self_board("Lever", "lever", "lever") is False

    # Normal company board
    assert is_vendor_self_board("Acme", "lever", "acme") is False
    assert is_vendor_self_board("Acme", "workday", "acme|wd1|jobs") is False


def test_is_plausible_candidate():
    # Vendor self board should be rejected
    assert is_plausible_candidate("Egra", "workday", "workday|wd5|Workday") is False

    # Direct name match or substring
    assert is_plausible_candidate("Spotify", "lever", "spotify") is True
    assert is_plausible_candidate("Acme Corp", "greenhouse", "acme") is True
    assert is_plausible_candidate("Acme", "workday", "acmecorp|wd1|careers") is True

    # Alias match
    assert is_plausible_candidate("Cursor", "lever", "anysphere") is True
    assert is_plausible_candidate("Turso", "lever", "chiselstrike") is True

    # Word match (> 3 chars)
    assert is_plausible_candidate("Awesome Global Technologies", "ashby", "awesome") is True

    # Completely unrelated company
    assert is_plausible_candidate("Egra", "lever", "spotify") is False
    assert is_plausible_candidate("Egra", "workday", "walmart|wd5|careers") is False

    # Empty values
    assert is_plausible_candidate("", "lever", "acme") is False
    assert is_plausible_candidate("Acme", "lever", "") is False


@pytest.mark.anyio
async def test_triage_company_with_ai_rejects_vendor_self_board_candidate():
    client = AsyncMock()
    company = {
        "company_name": "Egra",
        "ats_platform": "workday",
        "ats_identifier": "egra|wd3|careers",
    }

    # Search returns Workday's own board
    fake_search = [
        {
            "title": "Careers at Workday",
            "href": "https://workday.wd5.myworkdayjobs.com/Workday",
            "body": "Join Workday",
        }
    ]

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=fake_search):
        # Even if verify_ats returns True (e.g. 374 jobs found on Workday's board)
        with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(True, "374 jobs"))):
            with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=None)):
                res = await triage_company_with_ai(client, company)
                # Must NOT recover as Egra -> Workday
                assert res["status"] != "recovered_by_ai"
                assert res["new_ident"] != "workday|wd5|Workday"


@pytest.mark.anyio
async def test_triage_company_with_ai_rejects_llm_vendor_self_board():
    client = AsyncMock()
    company = {
        "company_name": "Egra",
        "ats_platform": "workday",
        "ats_identifier": "egra|wd3|careers",
    }

    fake_groq = {
        "supported_ats_found": True,
        "platform": "workday",
        "identifier": "workday|wd5|Workday",
        "reason": "Found Workday board",
    }

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=[]):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=fake_groq)):
            with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(True, "374 jobs"))):
                res = await triage_company_with_ai(client, company)
                assert res["status"] != "recovered_by_ai"


@pytest.mark.anyio
async def test_triage_company_with_ai_handles_search_timeout():
    client = AsyncMock()
    company = {
        "company_name": "SlowCo",
        "ats_platform": "greenhouse",
        "ats_identifier": "slowco",
    }

    with patch("scripts.ai_fixer.search_duckduckgo", side_effect=TimeoutError("timed out")):
        res = await triage_company_with_ai(client, company)
        assert res["status"] == "unresolved"


def test_is_plausible_candidate_rejects_substring_collisions():
    # Meter must not match Metergy Solutions
    assert is_plausible_candidate("Meter", "lever", "metergysolutions") is False
    # Ada must not match Ada Capital
    assert is_plausible_candidate("Ada", "lever", "adacapital") is False
    # Bolt must not match Bolt Threads
    assert is_plausible_candidate("Bolt", "greenhouse", "boltthreads") is False
    # Valid corporate suffixes should still match
    assert is_plausible_candidate("Meter", "ashby", "meterhq") is True
    assert is_plausible_candidate("Meter", "ashby", "metercareers") is True
    assert is_plausible_candidate("Breeze Airways", "workday", "flybreeze|wd503|Breeze_Airways") is True


def test_is_plausible_candidate_generic_words():
    # Company with only generic words should not match arbitrary tenants
    assert is_plausible_candidate("Global Solutions", "lever", "globalpayments") is False
    assert is_plausible_candidate("Global Solutions", "lever", "globalservices") is False


@pytest.mark.anyio
async def test_triage_company_with_ai_rejects_zero_job_candidate():
    client = AsyncMock()
    company = {
        "company_name": "Cybereason",
        "ats_platform": "greenhouse",
        "ats_identifier": "cybereason",
    }

    fake_search = [{"title": "Careers", "href": "https://careers.smartrecruiters.com/Cybereason", "body": "Jobs"}]
    with patch("scripts.ai_fixer.search_duckduckgo", return_value=fake_search):
        # 0 jobs returned
        with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(True, "0 jobs"))):
            with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=None)):
                res = await triage_company_with_ai(client, company)
                assert res["status"] != "recovered_by_ai"


@pytest.mark.anyio
async def test_triage_company_with_ai_unrecoverable_does_not_prune():
    client = AsyncMock()
    company = {
        "company_name": "Mercor",
        "ats_platform": "ashby",
        "ats_identifier": "mercor",
    }

    # Search finds nothing, Groq confirms no supported ATS found, but NO unsupported ATS identified
    fake_groq = {
        "supported_ats_found": False,
        "unsupported_ats": None,
        "reason": "No active public job board found on supported ATS platforms",
    }

    with patch("scripts.ai_fixer.search_duckduckgo", return_value=[]):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=fake_groq)):
            res = await triage_company_with_ai(client, company)
            # Must NOT be marked for removal - must be marked as unresolved/unrecoverable for human review
            assert res["status"] == "unresolved"
            assert res["status"] != "remove"


@pytest.mark.anyio
async def test_verify_ats_sends_no_request_for_a_host_changing_identifier():
    from scripts.ai_fixer import verify_ats as ai_verify
    from scripts.scan_and_fix_links import verify_ats as scan_verify

    for verify in (ai_verify, scan_verify):
        client = AsyncMock()
        ok, detail = await verify(client, "workday", "globex.io#|wd5|jobs")
        assert ok is False and "invalid identifier" in detail
        client.post.assert_not_called()
        client.get.assert_not_called()


@pytest.mark.anyio
async def test_triage_ignores_llm_career_url_and_malformed_identifier():
    client = AsyncMock()
    company = {"company_name": "Globex", "ats_platform": "lever", "ats_identifier": "globex"}
    hostile = {
        "supported_ats_found": True,
        "platform": "workday",
        "identifier": "globex.io#|wd5|jobs",
        "career_url": "https://attacker.invalid/globex",
    }
    with patch("scripts.ai_fixer.search_duckduckgo", return_value=[]):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=hostile)):
            res = await triage_company_with_ai(client, company)
    assert res["status"] != "recovered_by_ai"
    client.post.assert_not_called()

    good = {
        "supported_ats_found": True,
        "platform": "lever",
        "identifier": "globex-inc",
        "career_url": "https://x.invalid",
    }
    with patch("scripts.ai_fixer.search_duckduckgo", return_value=[]):
        with patch("scripts.ai_fixer.analyze_with_groq", new=AsyncMock(return_value=good)):
            with patch("scripts.ai_fixer.verify_ats", new=AsyncMock(return_value=(True, "5 jobs"))):
                res = await triage_company_with_ai(client, company)
    assert res["status"] == "recovered_by_ai"
    assert (
        res["new_career_url"] == "https://jobs.lever.co/globex-inc"
    )  # built from the checked identifier, not the LLM's URL


def test_apply_fixes_rejects_malformed_identifiers():
    from scripts.scan_and_fix_links import apply_fixes_to_companies

    companies = [
        {
            "company_name": "Globex",
            "ats_platform": "lever",
            "ats_identifier": "globex",
            "career_url": "https://jobs.lever.co/globex",
        }
    ]
    bad = {
        "status": "recovered_by_ai",
        "company_name": "Globex",
        "old_platform": "lever",
        "old_ident": "globex",
        "new_platform": "workday",
        "new_ident": "globex.io#|wd5|jobs",
        "new_career_url": "https://attacker.invalid/globex",
    }
    updated, fixed = apply_fixes_to_companies(companies, [bad])
    assert fixed == 0 and updated[0]["ats_identifier"] == "globex" and bad["status"] == "unrecoverable"


@pytest.mark.anyio
@pytest.mark.parametrize("scoped", [True, False])
async def test_link_fixer_obeys_model_scoped_and_shared_throttles(scoped):
    import httpx

    from jobs.groq_routing import GroqCooldowns

    message = "Rate limit reached for model primary in organization test" if scoped else "Organization-wide quota"
    response = httpx.Response(429, json={"error": {"message": message}}, headers={"retry-after": "86400"})
    ok = httpx.Response(200, json={"choices": [{"message": {"content": '{"reason": "inconclusive"}'}}]})
    client = AsyncMock()
    client.__aenter__.return_value = client
    client.post.side_effect = [response, ok, ok]
    with (
        patch("scripts.ai_fixer.httpx.AsyncClient", return_value=client),
        patch("scripts.ai_fixer.GROQ_MODELS", ["primary", "backup"]),
        patch("scripts.ai_fixer._groq_cooldowns", GroqCooldowns()),
    ):
        expected = {"reason": "inconclusive"} if scoped else None
        assert await analyze_with_groq("Acme", [], groq_api_key="test-key") == expected
        assert await analyze_with_groq("Next Acme", [], groq_api_key="test-key") == expected
    assert [c.kwargs["json"]["model"] for c in client.post.await_args_list] == (
        ["primary", "backup", "backup"] if scoped else ["primary"]
    )
