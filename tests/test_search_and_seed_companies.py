import json

from scripts.search_and_seed_companies import save_seed


def test_save_seed_deduplicates_board_keys_not_company_names(tmp_path):
    seed_path = tmp_path / "companies.json"
    first = {
        "company_name": "Acme",
        "career_url": "https://acme.wd5.myworkdayjobs.com/Careers",
        "ats_platform": "workday",
        "ats_identifier": "acme|wd5|Careers",
    }
    regional = {**first, "career_url": "https://acme.wd5.myworkdayjobs.com/EU", "ats_identifier": "acme|wd5|EU"}
    case_variant = {
        **first,
        "career_url": "https://acme.wd5.myworkdayjobs.com/careers",
        "ats_identifier": "acme|wd5|careers",
    }
    earlier = {
        "company_name": "Aardvark",
        "career_url": "https://jobs.lever.co/aardvark",
        "ats_platform": "lever",
        "ats_identifier": "aardvark",
    }

    save_seed(
        seed_path,
        [
            first,
            regional,
            case_variant,
            {**first, "company_name": "Acme alias"},
            {
                **first,
                "company_name": "Acme padded alias",
                "ats_platform": " workday ",
                "ats_identifier": " acme|wd5|Careers ",
            },
            earlier,
        ],
    )

    assert json.loads(seed_path.read_text(encoding="utf-8")) == [earlier, first, regional, case_variant]
