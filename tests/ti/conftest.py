def pytest_configure(config):
    config.addinivalue_line("markers", "e2e: networked end-to-end test (SKIP_E2E=1 to skip)")
