"""The alarm in Home Assistant, and through its HomeKit Bridge in Apple Home."""

from __future__ import annotations

from typing import Any

from homeassistant.components.alarm_control_panel import (
    AlarmControlPanelEntity,
    AlarmControlPanelEntityFeature,
    AlarmControlPanelState,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .alarm import AWAY, COUNTDOWN, DISARMED, HOME, LEAVING, TRIGGERED
from .const import DOOR
from .entity import HomeGuardEntity
from .guard import HomeGuardConfigEntry
from .people import Refused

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
    """Follows the same rules as Home Guard's own page. A shared account has to send a PIN as the code."""

    _attr_name = None
    _attr_code_arm_required = False
    _attr_supported_features = AlarmControlPanelEntityFeature.ARM_HOME | AlarmControlPanelEntityFeature.ARM_AWAY

    @property
    def alarm_state(self) -> AlarmControlPanelState:
        s = self.guard.alarm.snapshot
        armed = AlarmControlPanelState.ARMED_AWAY if s.mode == AWAY else AlarmControlPanelState.ARMED_HOME
        return STATES.get(s.state, armed)

    @property
    def changed_by(self) -> str | None:
        return self.guard.alarm.snapshot.changed_by

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        s, name, kind = self.guard.alarm.snapshot, self.guard.name_of, self.guard.kind
        return {
            "mode": s.mode,
            "tripped_by": name(s.tripped_by) if s.tripped_by else None,
            "open": [name(i) for i in s.open if kind(i) == DOOR],
            "ignored_until_closed": [name(i) for i in s.bypassed if kind(i) == DOOR],
            "not_responding": [name(i) for i in self.guard.not_responding()],
        }

    @property
    def _user_id(self) -> str | None:
        """None: the Home app or an automation."""
        return self._context.user_id if self._context else None

    async def _arm(self, mode: str) -> None:
        try:
            await self.guard.arm(mode, self._user_id)
        except Refused as err:
            raise ServiceValidationError(str(err)) from err

    async def async_alarm_arm_home(self, code: str | None = None) -> None:
        await self._arm(HOME)

    async def async_alarm_arm_away(self, code: str | None = None) -> None:
        await self._arm(AWAY)

    async def async_alarm_disarm(self, code: str | None = None) -> None:
        try:
            await self.guard.disarm(self._user_id, code)
        except Refused as err:
            raise ServiceValidationError(str(err)) from err
