import pytest

from net_safety import UnsafeUrlError, check_url_syntax


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1/",
        "http://10.0.0.5/x",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/",
        "http://[::1]/",
        "http://[fe80::1]/",
        "http://localhost/",
        "http://svc.internal/",
        "http://printer.local/",
        "file:///etc/passwd",
        "gopher://example.com/",
        "https://user:pass@example.com/",
        "https:///nohost",
    ],
)
def test_check_url_syntax_rejects_unsafe(url):
    with pytest.raises(UnsafeUrlError):
        check_url_syntax(url)


def test_check_url_syntax_accepts_public_and_enforces_https():
    assert check_url_syntax("https://jobs.example.com/x") == "jobs.example.com"
    assert check_url_syntax("http://93.184.216.34/") == "93.184.216.34"
    with pytest.raises(UnsafeUrlError):
        check_url_syntax("http://jobs.example.com/", require_https=True)
