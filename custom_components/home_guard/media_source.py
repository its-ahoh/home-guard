"""Lets media players fetch the sound that Home Guard plays now, and lists the sounds in the media browser."""

from __future__ import annotations

from homeassistant.components.media_player import MediaClass, MediaType
from homeassistant.components.media_source import BrowseMediaSource, MediaSource, MediaSourceItem, PlayMedia, Unresolvable
from homeassistant.core import HomeAssistant

from .const import ALARM_SOUNDS, COUNTDOWN_SOUNDS, DOMAIN, STATIC_URL
from .speakers import SOUND_URL, SOUNDS

NAMES = {
    **{f"countdown-{id}": f"Countdown: {name}" for id, name in COUNTDOWN_SOUNDS.items()},
    **{f"alarm-{id}": f"Siren: {name}" for id, name in ALARM_SOUNDS.items()},
}


async def async_get_media_source(hass: HomeAssistant) -> HomeGuardSounds:
    return HomeGuardSounds(hass)


class HomeGuardSounds(MediaSource):
    name = "Home Guard"

    def __init__(self, hass: HomeAssistant) -> None:
        super().__init__(DOMAIN)
        self.hass = hass

    async def async_resolve_media(self, item: MediaSourceItem) -> PlayMedia:
        if item.identifier in self.hass.data.get(SOUNDS, {}):
            return PlayMedia(SOUND_URL.format(name=item.identifier), "audio/wav")
        if item.identifier in NAMES:
            return PlayMedia(f"{STATIC_URL}/sounds/{item.identifier}.wav", "audio/wav")
        raise Unresolvable("Unknown sound")

    async def async_browse_media(self, item: MediaSourceItem) -> BrowseMediaSource:
        folder = _entry(None, "Home Guard", MediaClass.DIRECTORY)
        folder.children = [_entry(id, name, MediaClass.MUSIC) for id, name in NAMES.items()]
        return folder


def _entry(id: str | None, title: str, kind: MediaClass) -> BrowseMediaSource:
    return BrowseMediaSource(
        domain=DOMAIN,
        identifier=id,
        media_class=kind,
        media_content_type="audio/wav" if id else MediaType.MUSIC,
        title=title,
        can_play=bool(id),
        can_expand=not id,
    )
