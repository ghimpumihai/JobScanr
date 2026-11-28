import importlib
import sys


def test_default_production(monkeypatch):
    monkeypatch.delenv("DB_ENV", raising=False)
    monkeypatch.setattr(sys, "argv", ["app"])
    import config

    importlib.reload(config)
    assert config.DB_ENV == "production"


def test_staging_flag(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["app", "--staging"])
    import config

    importlib.reload(config)
    assert config.DB_ENV == "staging"


def test_db_env_staging(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["app"])
    monkeypatch.setenv("DB_ENV", "staging")
    import config

    importlib.reload(config)
    assert config.DB_ENV == "staging"


def test_explicit_load_environment(monkeypatch):
    import config

    env_prod = config.load_environment(staging=False)
    assert env_prod == "production"
    assert config.DB_ENV == "production"

    env_stage = config.load_environment(staging=True)
    assert env_stage == "staging"
    assert config.DB_ENV == "staging"


def test_setup_logging():
    import logging

    import config

    config.setup_logging(level=logging.DEBUG)
    root = logging.getLogger()
    assert root.level == logging.DEBUG
    assert len(root.handlers) > 0
    formatter = root.handlers[0].formatter
    assert "%(asctime)s" in formatter._fmt
    assert "%(levelname)s" in formatter._fmt


def test_default_profile_loaded():
    import config

    assert "titles" in config.PROFILE
    assert "levels" in config.PROFILE
    assert "software engineer" in config.PROFILE["titles"]


def test_load_profile_custom_path(tmp_path):
    import json

    import config

    custom = {"titles": ["rust engineer"], "levels": ["senior"]}
    profile_file = tmp_path / "custom_profile.json"
    profile_file.write_text(json.dumps(custom))

    loaded = config.load_profile(profile_file)
    assert loaded == custom
    assert config.PROFILE == custom


def test_load_profile_env_var(tmp_path, monkeypatch):
    import json

    import config

    custom = {"titles": ["go engineer"], "levels": ["staff"]}
    profile_file = tmp_path / "env_profile.json"
    profile_file.write_text(json.dumps(custom))

    monkeypatch.setenv("PROFILE_PATH", str(profile_file))
    loaded = config.load_profile()
    assert loaded == custom
    assert config.PROFILE == custom


def test_load_profile_cli_arg(tmp_path, monkeypatch):
    import json

    import config

    custom = {"titles": ["devops engineer"], "levels": ["lead"]}
    profile_file = tmp_path / "cli_profile.json"
    profile_file.write_text(json.dumps(custom))

    monkeypatch.delenv("PROFILE_PATH", raising=False)
    monkeypatch.setattr(sys, "argv", ["app", "--profile", str(profile_file)])
    loaded = config.load_profile()
    assert loaded == custom
    assert config.PROFILE == custom


def test_load_profile_refuses_a_missing_or_broken_file(tmp_path):
    import pytest

    import config

    broken = tmp_path / "broken.json"
    broken.write_text('{"titles": ["dev"],}')  # trailing comma
    listed = tmp_path / "list.json"
    listed.write_text("[]")
    for path, message in ((tmp_path / "missing.json", "cannot load"), (broken, "cannot load"), (listed, "object")):
        with pytest.raises(ValueError, match=message):
            config.load_profile(path)
