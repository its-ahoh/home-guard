"""Open only while the countdown runs, so that the Home app can send a notification for it.

HomeKit's security system has no countdown, so the Home app can't tell anyone about it otherwise.
"""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .alarm import COUNTDOWN
from .entity import HomeGuardEntity
from .guard import HomeGuardConfigEntry


async def async_setup_entry(
    hass: HomeAssistant, entry: HomeGuardConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([SecurityCountdown(entry.runtime_data, "countdown")])


class SecurityCountdown(HomeGuardEntity, BinarySensorEntity):
    # The name is part of the notification on the phone, so it says what is going on
    _attr_has_entity_name = False
    _attr_name = "Security Countdown"
    _attr_device_class = BinarySensorDeviceClass.OPENING

    @property
    def is_on(self) -> bool:
        return self.guard.alarm.snapshot.state == COUNTDOWN
