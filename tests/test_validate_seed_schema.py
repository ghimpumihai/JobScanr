import pytest

from scripts.validate_seed_schema import validate_companies


def test_validate_companies_valid():
    sample = [
        {
            "company_name": "Stripe",
            "career_url": "https://boards.greenhouse.io/stripe",
            "ats_platform": "greenhouse",
            "ats_identifier": "stripe",
        },
        {
            "company_name": "Adobe",
            "career_url": "https://adobe.wd5.myworkdayjobs.com/Careers",
            "ats_platform": "workday",
            "ats_identifier": "adobe|wd5|Careers",
        },
    ]
    errors = validate_companies(sample)
    assert errors == []


def test_validate_companies_missing_name():
    sample = [
        {
            "company_name": "",
            "career_url": "https://jobs.lever.co/test",
            "ats_platform": "lever",
            "ats_identifier": "test",
        }
    ]
    errors = validate_companies(sample)
    assert len(errors) == 1
    assert "missing or empty 'company_name'" in errors[0]


def test_validate_companies_unsupported_platform():
    sample = [
        {
            "company_name": "Acme",
            "career_url": "https://acme.com",
            "ats_platform": "unsupported_ats",
            "ats_identifier": "acme",
        }
    ]
    errors = validate_companies(sample)
    assert any("unsupported 'ats_platform'" in e for e in errors)


def test_validate_companies_invalid_workday_format():
    sample = [
        {
            "company_name": "Corp",
            "career_url": "https://corp.myworkdayjobs.com",
            "ats_platform": "workday",
            "ats_identifier": "invalid_workday_id",
        }
    ]
    errors = validate_companies(sample)
    assert any("invalid Workday identifier" in e for e in errors)


def test_validate_companies_duplicate_keys():
    sample = [
        {
            "company_name": "Stripe EU",
            "career_url": "https://boards.greenhouse.io/stripe",
            "ats_platform": "greenhouse",
            "ats_identifier": "stripe",
        },
        {
            "company_name": "Stripe US",
            "career_url": "https://boards.greenhouse.io/stripe",
            "ats_platform": "greenhouse",
            "ats_identifier": "stripe",
        },
    ]
    errors = validate_companies(sample)
    assert any("duplicate platform/identifier tuple" in e for e in errors)


def test_seed_file_identifiers_are_all_well_formed():
    """Guards the real seed so the stricter identifier rules never lock out an existing company."""
    import json

    from scripts.validate_seed_schema import DEFAULT_SEED_FILE, validate_companies

    assert validate_companies(json.loads(DEFAULT_SEED_FILE.read_text(encoding="utf-8"))) == []


def test_seed_refuses_an_invalid_companies_file(tmp_path, monkeypatch):
    import json

    from seed import seed

    bad = [
        {
            "company_name": "Globex",
            "ats_platform": "workday",
            "ats_identifier": "globex.io#|wd5|jobs",
            "career_url": "https://x",
        }
    ]
    f = tmp_path / "companies.json"
    f.write_text(json.dumps(bad))
    monkeypatch.setattr(seed, "SEED_FILE", f)
    monkeypatch.setattr(seed.queries, "upsert_companies", lambda c: pytest.fail("must not write an invalid seed"))
    monkeypatch.setattr("sys.argv", ["seed"])
    assert seed.main() == 1


def test_career_url_must_be_https():
    entry = {
        "company_name": "A",
        "ats_platform": "lever",
        "ats_identifier": "a",
        "career_url": "http://jobs.lever.co/a",
    }
    assert any("career_url" in e for e in validate_companies([entry]))
    assert not validate_companies([{**entry, "career_url": "https://jobs.lever.co/a"}])
