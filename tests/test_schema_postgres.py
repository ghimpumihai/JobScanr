"""db/schema.sql on a real, throwaway PostgreSQL: the security rules are checked by running them as the web role.

test_schema_security.py only reads the SQL text; this applies it (twice, as every deploy does) and tries forbidden
writes as a signed-in user. Needs SCHEMA_TEST_DATABASE_URL pointing at a local database it may change (CI starts
one); it refuses any other host, so it can never touch staging or production.
"""

import json
import os
import uuid
from urllib.parse import urlsplit

import psycopg
import pytest

import config
from db import queries

URL = os.environ.get("SCHEMA_TEST_DATABASE_URL", "")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not URL, reason="SCHEMA_TEST_DATABASE_URL is not set"),
]


@pytest.fixture(scope="module")
def db():
    assert urlsplit(URL).hostname in ("localhost", "127.0.0.1"), "schema tests run only against a local database"
    conn = psycopg.connect(URL, autocommit=True)
    with conn.cursor() as cur:
        # Supabase's web roles and its default grants, which the schema then narrows down.
        cur.execute(
            """
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                    CREATE ROLE authenticated NOLOGIN;
                END IF;
            END $$;
            GRANT USAGE ON SCHEMA public TO anon, authenticated;
            ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
            """
        )
        schema = queries.SCHEMA_PATH.read_text()
        cur.execute(schema)
        cur.execute(schema)  # idempotent: CI applies it on every push to main
        cur.execute("GRANT USAGE ON SCHEMA auth TO authenticated")

        ids: dict[str, object] = {}
        for who in ("a", "b"):
            auth_id = uuid.uuid4()
            cur.execute("INSERT INTO auth.users (id, email) VALUES (%s, %s)", (auth_id, f"{auth_id}@example.com"))
            cur.execute(
                """
                INSERT INTO users (auth_user_id, email, profile_filters, screening_defaults, gdpr_consent_at)
                VALUES (%s, %s, '{}', '{}', NOW()) RETURNING id
                """,
                (auth_id, f"{auth_id}@example.com"),
            )
            ids[f"{who}_auth"], ids[f"{who}_user"] = auth_id, cur.fetchone()[0]
        cur.execute(
            "INSERT INTO companies (name, ats_platform, ats_identifier) VALUES ('Co', 'greenhouse', %s) RETURNING id",
            (f"co-{uuid.uuid4()}",),
        )
        ids["company"] = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO job_postings (external_id, company_id, title) VALUES ('j1', %s, 'Junior Dev') RETURNING id",
            (ids["company"],),
        )
        ids["job"] = cur.fetchone()[0]
        for who in ("a", "b"):
            cur.execute(
                "INSERT INTO applications (user_id, job_posting_id, status) VALUES (%s, %s, 'manual_apply') RETURNING id",
                (ids[f"{who}_user"], ids["job"]),
            )
            ids[f"{who}_app"] = cur.fetchone()[0]
    yield conn, ids
    conn.close()


def run_as(conn, auth_id, sql: str, params: tuple = ()) -> int:
    """One statement as the signed-in web user `auth_id`, rolled back afterwards. Returns the rows it changed."""
    with conn.cursor() as cur, conn.transaction():
        cur.execute("SET LOCAL ROLE authenticated")
        cur.execute("SELECT set_config('request.jwt.claim.sub', %s, true)", (str(auth_id),))
        cur.execute(sql, params)
        changed = cur.rowcount
        raise psycopg.Rollback()
    return changed


def test_a_user_may_mark_their_own_application_applied(db):
    conn, ids = db
    assert (
        run_as(conn, ids["a_auth"], "UPDATE applications SET status = 'submitted' WHERE id = %s", (ids["a_app"],)) == 1
    )


def test_a_user_cannot_touch_another_users_application(db):
    conn, ids = db
    assert (
        run_as(conn, ids["a_auth"], "UPDATE applications SET status = 'submitted' WHERE id = %s", (ids["b_app"],)) == 0
    )


@pytest.mark.parametrize(
    "assignment",
    ["attempts = 99", "status = 'submitting'", "applied_at = NOW()"],
)
def test_a_user_may_change_only_the_status_and_only_between_allowed_states(db, assignment):
    conn, ids = db
    with pytest.raises(psycopg.errors.RaiseException):
        run_as(conn, ids["a_auth"], f"UPDATE applications SET {assignment} WHERE id = %s", (ids["a_app"],))


def test_resume_path_must_stay_in_the_users_own_folder(db):
    conn, ids = db
    sql = "UPDATE users SET resume_storage_path = %s WHERE id = %s"
    assert run_as(conn, ids["a_auth"], sql, (f"{ids['a_auth']}/cv.pdf", ids["a_user"])) == 1
    for path in (f"{ids['b_auth']}/cv.pdf", f"{ids['a_auth']}/../{ids['b_auth']}/cv.pdf"):
        with pytest.raises(psycopg.errors.RaiseException):
            run_as(conn, ids["a_auth"], sql, (path, ids["a_user"]))


def test_a_user_cannot_redirect_their_digest_to_another_address(db):
    conn, ids = db
    with pytest.raises(psycopg.errors.RaiseException, match="email"):
        run_as(conn, ids["a_auth"], "UPDATE users SET email = 'victim@example.com' WHERE id = %s", (ids["a_user"],))


def test_profile_filters_must_be_an_object(db):
    conn, ids = db
    sql = "UPDATE users SET profile_filters = %s::jsonb WHERE id = %s"
    assert run_as(conn, ids["a_auth"], sql, (json.dumps({"locations": ["Berlin"]}), ids["a_user"])) == 1
    with pytest.raises(psycopg.errors.CheckViolation):
        run_as(conn, ids["a_auth"], sql, ("[1]", ids["a_user"]))


def test_web_users_cannot_write_the_shared_catalog(db):
    conn, ids = db
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], "UPDATE job_postings SET title = 'x' WHERE id = %s", (ids["job"],))


def test_touch_seen_jobs_refreshes_last_seen_at(db, monkeypatch):
    conn, ids = db
    with conn.cursor() as cur:
        cur.execute("UPDATE job_postings SET last_seen_at = NOW() - INTERVAL '40 days' WHERE id = %s", (ids["job"],))
    monkeypatch.setattr(config, "DATABASE_URL", URL)
    try:
        assert queries.touch_seen_jobs([{"external_id": "j1", "company_id": ids["company"]}]) == 1
    finally:
        queries.close_pool()
    with conn.cursor() as cur:
        cur.execute("SELECT last_seen_at > NOW() - INTERVAL '1 minute' FROM job_postings WHERE id = %s", (ids["job"],))
        assert cur.fetchone()[0] is True
