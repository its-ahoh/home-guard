from unittest.mock import AsyncMock, patch

import pytest


@pytest.fixture(autouse=True)
def _custom_integrations(enable_custom_integrations):
    """Lets Home Assistant load custom_components/."""


@pytest.fixture(autouse=True)
def scan():
    """No test searches the real network."""
    with (
        patch("custom_components.home_guard.guard.pyatv.scan", AsyncMock(return_value=[])) as scan,
        patch("custom_components.home_guard.guard.zeroconf.async_get_async_instance", AsyncMock()),
        patch("homeassistant.components.zeroconf.async_setup", AsyncMock(return_value=True)),
    ):
        yield scan
