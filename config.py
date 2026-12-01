"""Central config: user profile configuration + env-driven secrets."""

import json
import logging
import os
import sys
import urllib.parse
from pathlib import Path

from dotenv import dotenv_values, load_dotenv

BASE_DIR = Path(__file__).parent


def _derive_supabase_url(db_url: str) -> str:
    """Derive https://<project-ref>.supabase.co from a direct or pooler DATABASE_URL."""
    if not db_url:
        return ""
    try:
        parsed = urllib.parse.urlparse(db_url)
        # 1. Pooler format: postgres.<project_ref>@aws-0-...pooler.supabase.com
        if parsed.username and "." in parsed.username:
            parts = parsed.username.split(".", 1)
            if len(parts) == 2 and parts[1]:
                return f"https://{parts[1]}.supabase.co"
        # 2. Direct format: db.<project_ref>.supabase.co
        if parsed.hostname and "supabase.co" in parsed.hostname:
            parts = parsed.hostname.split(".")
            if len(parts) >= 3 and parts[0] == "db":
                return f"https://{parts[1]}.supabase.co"
    except Exception:
        pass
    return ""


def setup_logging(level: int | str = logging.INFO) -> None:
    """Configure standard application logging format."""
    logging.basicConfig(
        level=level,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        force=True,
    )
    # Suppress verbose per-request HTTP logs that flood scrape output
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)


def load_environment(staging: bool | None = None) -> str:
    """Load the appropriate environment configuration without clobbering preset variables."""
    global DB_ENV, DATABASE_URL, DIGEST_EMAIL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
    if staging is None:
        is_staging = os.environ.get("DB_ENV") == "staging" or (hasattr(sys, "argv") and "--staging" in sys.argv)
    else:
        is_staging = staging

    if is_staging:
        DB_ENV = "staging"
        env_file = BASE_DIR / ".env.stage"
        # .env (production) is already loaded at import. A staging run never falls back to it: without .env.stage it
        # has only what the environment says explicitly (DATABASE_URL_STAGING), and an empty URL fails loudly.
        staged = dotenv_values(env_file) if env_file.is_file() else {}
        if staged:
            load_dotenv(env_file, override=True)
        else:
            logging.getLogger(__name__).warning(".env.stage not found: staging will not use .env (production)")
        DATABASE_URL = (os.environ.get("DATABASE_URL_STAGING") or staged.get("DATABASE_URL") or "").strip()
        DIGEST_EMAIL = (os.environ.get("DIGEST_EMAIL_TEST") or staged.get("DIGEST_EMAIL") or "").strip()
        # Production's Supabase URL and service-role key may already sit in the environment from .env: staging takes
        # its own from .env.stage, or derives the URL from its own database, and has no service-role key otherwise.
        SUPABASE_URL = (staged.get("SUPABASE_URL") or "").strip() or _derive_supabase_url(DATABASE_URL)
        SUPABASE_SERVICE_ROLE_KEY = (staged.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
        return DB_ENV
    else:
        DB_ENV = "production"
        load_dotenv(BASE_DIR / ".env", override=True)
        DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
        DIGEST_EMAIL = os.environ.get("DIGEST_EMAIL", "").strip()

    SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip() or _derive_supabase_url(DATABASE_URL)
    SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    return DB_ENV


# Initialize default environment
DB_ENV = "production"
DATABASE_URL = ""
DIGEST_EMAIL = ""
SUPABASE_URL = ""
SUPABASE_SERVICE_ROLE_KEY = ""
load_environment()


def load_profile(path: str | Path | None = None) -> dict:
    """Load search preferences from `path`, PROFILE_PATH, --profile, or the repo's profile.json.

    Raises when the file is missing or not a JSON object: running with other filters would hide the mistake.
    """
    global PROFILE
    profile_path = None
    if path:
        profile_path = Path(path)
    elif os.environ.get("PROFILE_PATH"):
        profile_path = Path(os.environ["PROFILE_PATH"])
    elif hasattr(sys, "argv") and "--profile" in sys.argv:
        idx = sys.argv.index("--profile")
        if idx + 1 < len(sys.argv):
            profile_path = Path(sys.argv[idx + 1])

    if profile_path is None:
        profile_path = BASE_DIR / "profile.json"

    try:
        loaded = json.loads(profile_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"cannot load profile {profile_path}: {exc}") from exc
    if not isinstance(loaded, dict):
        raise ValueError(f"profile {profile_path} must be a JSON object")
    PROFILE = loaded
    return loaded


PROFILE = load_profile()
