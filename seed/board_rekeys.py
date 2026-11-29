"""Preserve company and posting IDs when the same employer moves its board."""

import json
import logging
from pathlib import Path

from ats_identifiers import identifier_error
from db import queries

logger = logging.getLogger(__name__)
REKEY_DIR = Path(__file__).with_name("rekeys")
BoardKey = tuple[str, str]
_REKEY_SQL = """
    WITH rekeyed AS (
        UPDATE companies AS old
        SET ats_platform = %s, ats_identifier = %s, name = %s, career_url = %s
        WHERE old.ats_platform = %s AND old.ats_identifier = %s
          AND NOT EXISTS (
              SELECT 1 FROM companies AS target
              WHERE target.ats_platform = %s AND target.ats_identifier = %s
          )
        RETURNING id
    )
    DELETE FROM workday_board_state
    WHERE company_id IN (SELECT id FROM rekeyed)
"""


def load_board_rekeys(directory: Path = REKEY_DIR) -> dict[BoardKey, BoardKey]:
    rekeys: dict[BoardKey, BoardKey] = {}
    targets: set[BoardKey] = set()
    for path in sorted(directory.glob("*.json")):
        entries = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(entries, list):
            raise ValueError(f"{path}: expected a list of board rekeys")
        for row in entries:
            if not isinstance(row, list) or len(row) != 4 or not all(isinstance(value, str) and value for value in row):
                raise ValueError(f"{path}: invalid board rekey: {row!r}")
            old, new = (row[0], row[1]), (row[2], row[3])
            if old == new or old in rekeys or new in targets or any(identifier_error(*key) for key in (old, new)):
                raise ValueError(f"{path}: invalid or duplicate board rekey: {row!r}")
            rekeys[old] = new
            targets.add(new)
    if rekeys.keys() & targets:
        raise ValueError("Chained board rekeys are not supported; review the historical identities first")
    return rekeys


def apply_board_rekeys(companies: list[dict], rekeys: dict[BoardKey, BoardKey]) -> set[BoardKey]:
    """Move matching rows in place and protect legacy keys from the subsequent prune.

    If both keys already exist, leave both rows untouched rather than merging or deleting
    postings and applications. An explicit reconciliation would be needed in that case.
    """
    if not rekeys:
        return set()
    by_key = {(c["ats_platform"], c["ats_identifier"]): c for c in companies}
    with queries.get_connection() as conn, conn.cursor() as cur:
        for old, new in rekeys.items():
            target = by_key.get(new)
            if target is None or old in by_key:
                # One side of the explicit migration is not represented as expected.
                # Retain any historical source row, but never rekey from incomplete data.
                logger.warning("Skipping board rekey %s -> %s: seed does not describe a replacement", old, new)
                continue
            cur.execute(_REKEY_SQL, (*new, target["company_name"], target["career_url"], *old, *new))
            cur.execute("SELECT 1 FROM companies WHERE ats_platform = %s AND ats_identifier = %s", old)
            if cur.fetchone() is not None:
                logger.warning("Both board keys exist %s -> %s; preserving both company rows", old, new)
    return set(rekeys)
