"""Home Guard: a home alarm for the doors and windows in Home Assistant, with a siren on HomePods and other speakers."""

from __future__ import annotations

import hashlib
from pathlib import Path

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType

from .airplay import SOUNDS_DIR
from .const import DOMAIN, PANEL_URL, STATIC_URL
from .guard import Guard, HomeGuardConfigEntry
from .speakers import SoundView
from .websocket import COMMANDS

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
PLATFORMS = [Platform.ALARM_CONTROL_PANEL, Platform.BINARY_SENSOR]
PANEL_DIR = Path(__file__).parent / "panel"


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    await hass.http.async_register_static_paths(
        [
            StaticPathConfig(f"{STATIC_URL}/panel", str(PANEL_DIR), True),
            StaticPathConfig(f"{STATIC_URL}/sounds", str(SOUNDS_DIR), True),
        ]
    )
    hass.http.register_view(SoundView())
    for command in COMMANDS:
        websocket_api.async_register_command(hass, command)
    return True


def _panel_version() -> str:
    """Changes with the page, so that browsers and the app don't keep an old one."""
    return hashlib.sha256((PANEL_DIR / "panel.js").read_bytes()).hexdigest()[:12]


async def async_setup_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> bool:
    entry.runtime_data = Guard(hass, entry)
    version = entry.runtime_data.page_version = await hass.async_add_executor_job(_panel_version)
    await entry.runtime_data.start()
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL,
        webcomponent_name="home-guard-panel",
        sidebar_title="Home Guard",
        sidebar_icon="mdi:shield-home",
        module_url=f"{STATIC_URL}/panel/panel.js?v={version}",
        config={"static": STATIC_URL},
    )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        frontend.async_remove_panel(hass, PANEL_URL)
        await entry.runtime_data.stop()
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> None:
    """Forgets everything when Home Guard is taken out of Home Assistant."""
    for key in (DOMAIN, f"{DOMAIN}.history", f"{DOMAIN}.volumes"):
        await Store(hass, 1, key).async_remove()
