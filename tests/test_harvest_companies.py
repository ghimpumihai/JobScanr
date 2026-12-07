import json
from pathlib import Path

import httpx
import pytest

from scripts import harvest_companies as harvester


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    seed = tmp_path / "seed" / "companies.json"
    monkeypatch.setattr(harvester, "SEED_FILE", seed)
    monkeypatch.setattr("sys.argv", ["harvest_companies"])
    return seed


def assert_rejected(catalog, caplog, monkeypatch, message):
    def unexpected_io(*args, **kwargs):
        pytest.fail("No network client or write should be attempted for a broken catalog")

    with monkeypatch.context() as m:
        m.setattr(harvester.httpx, "AsyncClient", unexpected_io)
        m.setattr(Path, "write_text", unexpected_io)
        m.setattr(Path, "mkdir", unexpected_io)
        assert harvester.main() == 1
    assert "Could not load seed catalog" in caplog.text
    assert str(catalog) in caplog.text
    assert message in caplog.text


@pytest.mark.parametrize(
    ("contents", "message"),
    [
        (b"[", "Expecting value"),
        (b"\xff", "invalid start byte"),
        (b"{}", "Expected a JSON array"),
        (b"[0]", "Expected an object at row 1"),
        (b'[{"ats_platform": []}]', "company_name at row 1"),
        (
            b'[{"company_name":"Example", "career_url":"https://example.test", "ats_platform":"lever", "ats_identifier": []}]',
            "ats_identifier at row 1",
        ),
    ],
)
def test_invalid_existing_catalog_is_not_overwritten(catalog, caplog, monkeypatch, contents, message):
    catalog.parent.mkdir()
    catalog.write_bytes(contents)
    assert_rejected(catalog, caplog, monkeypatch, message)
    assert catalog.read_bytes() == contents


def test_unreadable_existing_catalog_is_not_treated_as_missing(catalog, caplog, monkeypatch):
    original = b"[]"
    catalog.parent.mkdir()
    catalog.write_bytes(original)

    def deny_read(*args, **kwargs):
        raise PermissionError("test read denied")

    monkeypatch.setattr(Path, "read_text", deny_read)
    assert_rejected(catalog, caplog, monkeypatch, "test read denied")
    assert catalog.read_bytes() == original


@pytest.mark.parametrize("existing", [None, []], ids=["missing", "empty-array"])
def test_empty_catalog_bootstraps_without_real_requests(catalog, monkeypatch, existing):
    if existing is not None:
        catalog.parent.mkdir()
        catalog.write_text(json.dumps(existing), encoding="utf-8")
    src = "https://fixtures.example/jobs.json"
    monkeypatch.setattr(harvester, "SOURCES", [src])

    def respond(request):
        assert str(request.url) == src
        return httpx.Response(200, json=[{"company_name": "Acme", "url": "https://boards.greenhouse.io/acme/jobs/1"}])

    async def verify(client, row):
        return {**row, "ok": True}

    real_client = httpx.AsyncClient
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(harvester.httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs))
    monkeypatch.setattr(harvester, "validate_company", verify)

    assert harvester.main() == 0
    rows = json.loads(catalog.read_text(encoding="utf-8"))
    assert [row["ats_identifier"] for row in rows] == ["acme"]


def test_valid_existing_catalog_is_preserved_and_extended(catalog, monkeypatch):
    existing_row = {
        "company_name": "Existing Co",
        "career_url": "https://job-boards.greenhouse.io/existingco",
        "ats_platform": "greenhouse",
        "ats_identifier": "existingco",
        "notes": "synthetic extra field",
    }
    catalog.parent.mkdir()
    catalog.write_text(json.dumps([existing_row]), encoding="utf-8")
    src = "https://fixtures.example/jobs.json"
    monkeypatch.setattr(harvester, "SOURCES", [src])

    def respond(request):
        assert str(request.url) == src
        return httpx.Response(
            200,
            json=[
                {"company_name": "Existing Co Renamed", "url": "https://boards.greenhouse.io/existingco/jobs/9"},
                {"company_name": "Newco", "url": "https://jobs.lever.co/newco/abc"},
            ],
        )

    validated = []

    async def verify(client, row):
        validated.append((row["ats_platform"], row["ats_identifier"]))
        return {**row, "ok": True, "detail": "synthetic"}

    real_client = httpx.AsyncClient
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(harvester.httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs))
    monkeypatch.setattr(harvester, "validate_company", verify)

    assert harvester.main() == 0
    assert validated == [("lever", "newco")]
    rows = json.loads(catalog.read_text(encoding="utf-8"))
    assert rows == [
        existing_row,
        {
            "company_name": "Newco",
            "career_url": "https://jobs.lever.co/newco",
            "ats_platform": "lever",
            "ats_identifier": "newco",
        },
    ]
