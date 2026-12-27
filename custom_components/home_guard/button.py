"""Plays the chime once, to check the speakers."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .airplay import SpeakerError
from .entity import HomeGuardEntity
from .guard import HomeGuardConfigEntry


async def async_setup_entry(
    hass: HomeAssistant, entry: HomeGuardConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([TestSpeakers(entry.runtime_data, "test_speakers")])


class TestSpeakers(HomeGuardEntity, ButtonEntity):
    _attr_translation_key = "test_speakers"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    async def async_press(self) -> None:
        if not self.guard.speakers_on():
            raise HomeAssistantError("No speaker found, or all of them are switched off")
        try:
            await self.guard.test_speakers()
        except SpeakerError as err:
            raise HomeAssistantError(str(err)) from err
