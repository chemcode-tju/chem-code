import pytest

from chemistry_agent.core.config import Settings


@pytest.fixture
def settings_factory(tmp_path):
    def create(**overrides):
        values = {
            "_env_file": None,
            "deepseek_api_key": "test-only-key",
            "deepseek_base_url": "https://deepseek.test/v1",
            "deepseek_model": "deepseek-flash",
            "deepseek_thinking": False,
            "database_path": tmp_path / "agent.sqlite3",
            "tokenizer_path": tmp_path / "missing-tokenizer.json",
            "platform_path": tmp_path / "aiida",
        }
        if overrides.get("automation_enabled"):
            # These integration tests use the byte-per-token fallback, not a tokenizer.
            # Leave room for the growing automation tool schemas; context tests set their own limit.
            values["context_window_tokens"] = 131072
        return Settings(**(values | overrides))

    return create


@pytest.fixture
def sample_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    """Add a test-only record lookup to apps whose simulated provider requests it."""
    from sample_tools import sample_record

    from chemistry_agent.agents.tools import Tool, ToolRegistry

    register = ToolRegistry.__init__

    def with_samples(registry: ToolRegistry, extra_tools: list[Tool] | None = None) -> None:
        register(registry, [*(extra_tools or []), sample_record()])

    monkeypatch.setattr(ToolRegistry, "__init__", with_samples)
