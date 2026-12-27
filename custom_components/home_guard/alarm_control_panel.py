"""The alarm in Home Assistant, and through its HomeKit Bridge in Apple Home."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from homeassistant.components.alarm_control_panel import (
    AlarmControlPanelEntity,
    AlarmControlPanelEntityFeature,
    AlarmControlPanelState,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .alarm import AWAY, COUNTDOWN, DISARMED, HOME, LEAVING, TRIGGERED, AlarmError
from .entity import HomeGuardEntity
from .guard import SIGNAL_CHANGED, HomeGuardConfigEntry

STATES = {
    DISARMED: AlarmControlPanelState.DISARMED,
    LEAVING: AlarmControlPanelState.ARMING,
    COUNTDOWN: AlarmControlPanelState.PENDING,
    TRIGGERED: AlarmControlPanelState.TRIGGERED,
}


async def async_setup_entry(
    hass: HomeAssistant, entry: HomeGuardConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([HomeGuardAlarm(entry.runtime_data, "alarm")])


class HomeGuardAlarm(HomeGuardEntity, AlarmControlPanelEntity):
    _attr_name = None
    _attr_code_arm_required = False
    _attr_supported_features = AlarmControlPanelEntityFeature.ARM_HOME | AlarmControlPanelEntityFeature.ARM_AWAY

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(async_dispatcher_connect(self.hass, SIGNAL_CHANGED, self._update))
        self._read()

    @callback
    def _update(self) -> None:
        self._read()
        self.async_write_ha_state()

    @callback
    def _read(self) -> None:
        s = self.guard.alarm.snapshot
        armed = AlarmControlPanelState.ARMED_AWAY if s.mode == AWAY else AlarmControlPanelState.ARMED_HOME
        self._attr_alarm_state = STATES.get(s.state, armed)
        self._attr_changed_by = s.changed_by
        name = self.guard.name_of
        self._attr_extra_state_attributes: dict[str, Any] = {
            "mode": s.mode,
            "ends_at": datetime.fromtimestamp(s.ends_at, UTC).isoformat() if s.ends_at else None,
            "tripped_by": name(s.tripped_by) if s.tripped_by else None,
            "open": [name(i) for i in s.open],
            "ignored_until_closed": [name(i) for i in s.bypassed],
            "not_responding": [name(i) for i in self.guard.not_responding()],
            "watched": [name(i) for i in self.guard.watched()],
        }

    async def _who(self) -> str | None:
        """The person who did this. None: the Home app or an automation, which don't say who."""
        if not self._context or not self._context.user_id:
            return None
        user = await self.hass.auth.async_get_user(self._context.user_id)
        return user.name if user else None

    async def _arm(self, mode: str) -> None:
        try:
            self.guard.arm(mode, await self._who())
        except AlarmError as err:
            raise ServiceValidationError(str(err)) from err

    async def async_alarm_arm_home(self, code: str | None = None) -> None:
        await self._arm(HOME)

    async def async_alarm_arm_away(self, code: str | None = None) -> None:
        await self._arm(AWAY)

    async def async_alarm_disarm(self, code: str | None = None) -> None:
        self.guard.alarm.disarm(await self._who())
