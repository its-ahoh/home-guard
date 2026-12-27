"""Home Guard: a home alarm for the doors and windows in Home Assistant, with a siren on HomePods."""

from __future__ import annotations

from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DOMAIN
from .guard import Guard, HomeGuardConfigEntry

PLATFORMS = [Platform.ALARM_CONTROL_PANEL, Platform.BUTTON]


async def async_setup_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> bool:
    entry.runtime_data = Guard(hass, entry)
    await entry.runtime_data.start()
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.stop()
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: HomeGuardConfigEntry) -> None:
    """Forgets everything when Home Guard is taken out of Home Assistant."""
    await Store(hass, 1, DOMAIN).async_remove()
