"""What the entities share."""

from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity import Entity

from .const import DOMAIN
from .guard import Guard


class HomeGuardEntity(Entity):
    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, guard: Guard, key: str) -> None:
        self.guard = guard
        self._attr_unique_id = f"{guard.entry.entry_id}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, guard.entry.entry_id)}, name="Home Guard", entry_type=DeviceEntryType.SERVICE
        )
