"""Adding Home Guard, and its settings."""

from __future__ import annotations

from typing import Any

import probatio

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import callback
from homeassistant.helpers import selector

from .alarm import DISARMED
from .const import (
    ALARM_SOUNDS,
    CONF_ALARM_SOUND,
    CONF_ALARM_VOLUME,
    CONF_COUNTDOWN_SECONDS,
    CONF_COUNTDOWN_SOUND,
    CONF_COUNTDOWN_VOLUME,
    CONF_LEAVE_SECONDS,
    CONF_SENSORS_OFF,
    CONF_SPEAKERS,
    CONF_SPEAKERS_OFF,
    CONF_SPEAKERS_ON,
    COUNTDOWN_SOUNDS,
    DOMAIN,
    DOOR_CLASSES,
    MAX_SECONDS,
)
from .guard import Guard, HomeGuardConfigEntry


class HomeGuardConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is None:
            return self.async_show_form(step_id="user")
        return self.async_create_entry(title="Home Guard", data={})

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: HomeGuardConfigEntry) -> OptionsFlow:
        return HomeGuardOptionsFlow()


def _number(maximum: int, unit: str, minimum: int = 0) -> probatio.All:
    config = selector.NumberSelectorConfig(
        min=minimum, max=maximum, step=5, unit_of_measurement=unit, mode=selector.NumberSelectorMode.BOX
    )
    return probatio.All(selector.NumberSelector(config), probatio.Coerce(int))


def _choice(options: list[str], key: str) -> selector.SelectSelector:
    return selector.SelectSelector(selector.SelectSelectorConfig(options=options, translation_key=key))


class HomeGuardOptionsFlow(OptionsFlow):
    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        guard: Guard | None = getattr(self.config_entry, "runtime_data", None)
        if guard is None:
            return self.async_abort(reason="not_running")
        if guard.alarm.snapshot.state != DISARMED:
            return self.async_abort(reason="disarm_first")
        if user_input is not None:
            chosen = user_input.pop(CONF_SPEAKERS, [])
            known = guard.speakers.values()
            user_input[CONF_SPEAKERS_OFF] = [s.id for s in known if s.homepod and s.id not in chosen]
            user_input[CONF_SPEAKERS_ON] = [s.id for s in known if not s.homepod and s.id in chosen]
            return self.async_create_entry(data=user_input)

        schema: dict[Any, Any] = {
            probatio.Required(CONF_LEAVE_SECONDS): _number(MAX_SECONDS, "s"),
            probatio.Required(CONF_COUNTDOWN_SECONDS): _number(MAX_SECONDS, "s"),
            probatio.Optional(CONF_SENSORS_OFF): selector.EntitySelector(
                selector.EntitySelectorConfig(
                    filter=selector.EntityFilterSelectorConfig(domain="binary_sensor", device_class=DOOR_CLASSES),
                    multiple=True,
                )
            ),
        }
        if guard.speakers:
            options = [
                selector.SelectOptionDict(value=s.id, label=s.name)
                for s in sorted(guard.speakers.values(), key=lambda s: s.name)
            ]
            schema[probatio.Optional(CONF_SPEAKERS)] = selector.SelectSelector(
                selector.SelectSelectorConfig(options=options, multiple=True, mode=selector.SelectSelectorMode.LIST)
            )
        schema |= {
            probatio.Required(CONF_COUNTDOWN_SOUND): _choice(COUNTDOWN_SOUNDS, CONF_COUNTDOWN_SOUND),
            probatio.Required(CONF_COUNTDOWN_VOLUME): _number(100, "%", 5),
            probatio.Required(CONF_ALARM_SOUND): _choice(ALARM_SOUNDS, CONF_ALARM_SOUND),
            # Never 0: a silent siren should be a speaker switched off
            probatio.Required(CONF_ALARM_VOLUME): _number(100, "%", 5),
        }
        shown = {**guard.settings, CONF_SPEAKERS: list(guard.speakers_on())}
        return self.async_show_form(
            step_id="init", data_schema=self.add_suggested_values_to_schema(probatio.Schema(schema), shown)
        )
