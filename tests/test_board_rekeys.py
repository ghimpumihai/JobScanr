import json
from unittest.mock import MagicMock

import pytest

from seed import board_rekeys

OLD = ("workday", "example|wd5|Old")
NEW = ("workday", "example|wd5|New")
SEED = [
    {"company_name": "Example", "ats_platform": NEW[0], "ats_identifier": NEW[1], "career_url": "https://example.com"}
]


def test_load_board_rekeys(tmp_path):
    (tmp_path / "valid.json").write_text(json.dumps([[*OLD, *NEW]]))
    assert board_rekeys.load_board_rekeys(tmp_path) == {OLD: NEW}
    (tmp_path / "duplicate.json").write_text(json.dumps([[*OLD, *NEW]]))
    with pytest.raises(ValueError, match="duplicate"):
        board_rekeys.load_board_rekeys(tmp_path)


def test_migration_keeps_legacy_key_away_from_prune(monkeypatch):
    pool = MagicMock()
    cur = pool.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
    cur.fetchone.return_value = (1,)  # both keys already existed
    monkeypatch.setattr(board_rekeys.queries, "get_connection", pool)
    assert board_rekeys.apply_board_rekeys(SEED, {OLD: NEW}) == {OLD}
    sql, params = cur.execute.call_args_list[0].args
    assert "UPDATE companies" in sql
    assert "NOT EXISTS" in sql
    assert "DELETE FROM companies" not in sql
    assert params == (*NEW, "Example", "https://example.com", *OLD, *NEW)


def test_migration_does_not_rekey_if_destination_is_not_in_seed(monkeypatch):
    pool = MagicMock()
    cur = pool.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
    monkeypatch.setattr(board_rekeys.queries, "get_connection", pool)
    assert board_rekeys.apply_board_rekeys([], {OLD: NEW}) == {OLD}
    cur.execute.assert_not_called()
