"""The alarm itself: five states, and nothing of Home Assistant.

    disarmed -arm-> leaving -time to leave ends-> armed -sensor opens-> countdown
    (only Away has a time to leave; Home goes straight to armed)
    countdown -countdown ends-> triggered;   any state -disarm-> disarmed
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict, dataclass, field, fields
import secrets
from typing import Any

from .const import MAX_SECONDS

HOME = "home"
AWAY = "away"

DISARMED = "disarmed"
LEAVING = "leaving"
ARMED = "armed"
COUNTDOWN = "countdown"
TRIGGERED = "triggered"


class AlarmError(Exception):
    """The alarm can't do this now."""


@dataclass
class Snapshot:
    """Everything the alarm has to remember over a restart."""

    state: str = DISARMED
    # Mode while leaving, armed, in countdown or triggered
    mode: str | None = None
    # When the time to leave or the countdown ends, in seconds since 1970
    ends_at: float | None = None
    # Countdown length in use, taken from the settings when armed
    countdown_seconds: int = 0
    # Sensor that started the countdown
    tripped_by: str | None = None
    # Sensors that are open, or notice somebody, right now
    open: list[str] = field(default_factory=list)
    # Sensors that were open when arming; ignored until they close
    bypassed: list[str] = field(default_factory=list)
    changed_by: str | None = None
    # When this state began
    since: float = 0
    # Names one countdown and its alarm, so that an old notification can't disarm later
    incident: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Snapshot:
        known = {f.name for f in fields(cls)}
        return cls(**{k: v for k, v in data.items() if k in known})


def clamp_seconds(seconds: float) -> int:
    return min(MAX_SECONDS, max(0, round(seconds)))


class Alarm:
    """Call `start` once, then arm, disarm and sensor_changed. `on_change` runs after every change, then `on_event` for the history."""

    def __init__(
        self,
        snapshot: Snapshot,
        on_change: Callable[[], None],
        on_event: Callable[[str, str | None], None],
        now: Callable[[], float],
        call_later: Callable[[float, Callable[[], None]], Callable[[], None]],
    ) -> None:
        self.snapshot = snapshot
        self._on_change = on_change
        self._on_event = on_event  # gets the event, and the sensor if there is one
        self._now = now
        self._call_later = call_later  # returns a function that cancels
        self._cancel_timer: Callable[[], None] | None = None

    def start(self) -> None:
        """Picks up a timer that ran before a restart, or finishes it if it ran out meanwhile."""
        s = self.snapshot
        if s.state in (LEAVING, COUNTDOWN) and s.ends_at is not None:
            self._start_timer(s.ends_at - self._now())

    def stop(self) -> None:
        """Stops the clock, but remembers when the timer ends."""
        if self._cancel_timer:
            self._cancel_timer()
        self._cancel_timer = None

    def arm(self, mode: str, leave_seconds: float, countdown_seconds: float, by: str | None = None) -> None:
        """Arms, or switches mode while armed. Refused during a countdown or alarm.

        `leave_seconds` only counts for Away, as people stay in with Home.
        """
        s = self.snapshot
        if s.state in (COUNTDOWN, TRIGGERED):
            raise AlarmError("Disarm first: the alarm is going off or counting down")
        leave = clamp_seconds(leave_seconds) if mode == AWAY else 0
        going_out = s.state == ARMED and mode == AWAY and s.mode != AWAY and leave > 0
        keeps_state = (s.state == ARMED and not going_out) or (s.state == LEAVING and leave > 0)
        s.mode = mode
        s.countdown_seconds = clamp_seconds(countdown_seconds)
        s.changed_by = by
        if not keeps_state:
            self.stop()
            s.bypassed = list(s.open)
            s.tripped_by = None
            if leave:
                self._enter(LEAVING)
                s.ends_at = self._now() + leave
                self._start_timer(leave)
            else:
                self._enter(ARMED)
        self._changed(s.state)

    def disarm(self, by: str | None = None) -> None:
        """Whoever calls this has checked the person."""
        s = self.snapshot
        self.stop()
        self._enter(DISARMED)
        s.mode = s.tripped_by = s.incident = None
        s.bypassed = []
        s.changed_by = by
        self._changed(DISARMED)

    def sensor_changed(self, sensor: str, is_open: bool, *, trips: bool = True, log: bool = True) -> None:
        """A door opened or closed, or movement began or ended. Telling the same twice does nothing.

        `trips`: it counts in the mode in use. `log`: opening and closing go into the history.
        """
        s = self.snapshot
        if is_open == (sensor in s.open):
            return
        if not is_open:
            self.forget_sensor(sensor)
            if log:
                self._on_event("sensor_closed", sensor)
            return
        s.open = [*s.open, sensor]
        if s.state == ARMED and trips and sensor not in s.bypassed:
            s.tripped_by = sensor
            s.changed_by = None
            s.incident = secrets.token_hex(4)
            if s.countdown_seconds:
                self._enter(COUNTDOWN)
                s.ends_at = self._now() + s.countdown_seconds
                self._start_timer(s.countdown_seconds)
            else:
                self._enter(TRIGGERED)
            self._on_change()
            if log:
                self._on_event("sensor_open", sensor)
            self._on_event(s.state, sensor)
            return
        self._on_change()
        if log:
            self._on_event("sensor_open", sensor)

    def forget_sensor(self, sensor: str) -> None:
        """It closed, or it isn't watched any more."""
        s = self.snapshot
        if sensor not in s.open and sensor not in s.bypassed:
            return
        s.open = [i for i in s.open if i != sensor]
        s.bypassed = [i for i in s.bypassed if i != sensor]
        self._on_change()

    def _start_timer(self, seconds: float) -> None:
        self.stop()
        self._cancel_timer = self._call_later(max(0, seconds), self._timer_ended)

    def _timer_ended(self) -> None:
        self._cancel_timer = None
        s = self.snapshot
        self._enter(ARMED if s.state == LEAVING else TRIGGERED)
        self._changed(s.state, s.tripped_by)

    def _enter(self, state: str) -> None:
        s = self.snapshot
        s.since = self._now()
        s.state = state
        s.ends_at = None

    def _changed(self, event: str, sensor: str | None = None) -> None:
        self._on_change()
        self._on_event(event, sensor)
