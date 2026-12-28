import pytest

from custom_components.home_guard.alarm import Alarm, AlarmError, Snapshot


class Clock:
    """A clock the test moves by hand."""

    def __init__(self):
        self.now = 1000.0
        self.timers = []

    def call_later(self, seconds, done):
        timer = (self.now + seconds, done)
        self.timers.append(timer)
        return lambda: timer in self.timers and self.timers.remove(timer)

    def advance(self, seconds):
        target = self.now + seconds
        while due := sorted((t for t in self.timers if t[0] <= target), key=lambda t: t[0]):
            self.timers.remove(due[0])
            self.now = due[0][0]
            due[0][1]()
        self.now = target


def make(clock=None, snapshot=None):
    clock = clock or Clock()
    clock.events = []
    alarm = Alarm(snapshot or Snapshot(), lambda: None, lambda *e: clock.events.append(e), lambda: clock.now, clock.call_later)
    alarm.start()
    return alarm, clock


def arm(alarm, mode, leave=60, countdown=30):
    alarm.arm(mode, leave, countdown, "Alex")


def test_away_waits_for_people_to_leave():
    alarm, clock = make()
    arm(alarm, "away", 10)
    clock.advance(9)
    assert alarm.snapshot.state == "leaving"
    clock.advance(1)
    assert alarm.snapshot.state == "armed"
    assert alarm.snapshot.ends_at is None


def test_home_arms_at_once():
    alarm, _ = make()
    arm(alarm, "home")
    assert alarm.snapshot.state == "armed"


def test_a_door_while_leaving_does_nothing():
    alarm, clock = make()
    arm(alarm, "away", 10)
    alarm.sensor_changed("front", True)
    alarm.sensor_changed("front", False)
    clock.advance(10)
    assert alarm.snapshot.state == "armed"


def test_a_door_starts_the_countdown_then_the_alarm():
    alarm, clock = make()
    arm(alarm, "home", countdown=45)
    alarm.sensor_changed("window", True)
    assert (alarm.snapshot.state, alarm.snapshot.tripped_by) == ("countdown", "window")
    clock.advance(44)
    assert alarm.snapshot.state == "countdown"
    clock.advance(1)
    assert (alarm.snapshot.state, alarm.snapshot.tripped_by) == ("triggered", "window")


def test_closing_the_door_does_not_stop_the_countdown():
    alarm, clock = make()
    arm(alarm, "home")
    alarm.sensor_changed("front", True)
    alarm.sensor_changed("front", False)
    clock.advance(30)
    assert alarm.snapshot.state == "triggered"


def test_a_countdown_of_0_triggers_at_once():
    alarm, _ = make()
    arm(alarm, "home", countdown=0)
    alarm.sensor_changed("front", True)
    assert alarm.snapshot.state == "triggered"


def test_disarming_stops_the_countdown():
    alarm, clock = make()
    arm(alarm, "home")
    alarm.sensor_changed("front", True)
    alarm.disarm("Alex")
    clock.advance(60)
    assert (alarm.snapshot.state, alarm.snapshot.changed_by) == ("disarmed", "Alex")


def test_a_window_open_when_arming_is_ignored_until_it_closes():
    alarm, _ = make()
    alarm.sensor_changed("kitchen", True)
    arm(alarm, "home")
    assert alarm.snapshot.bypassed == ["kitchen"]
    alarm.sensor_changed("kitchen", True)
    alarm.sensor_changed("kitchen", False)
    assert alarm.snapshot.state == "armed"
    alarm.sensor_changed("kitchen", True)
    assert alarm.snapshot.state == "countdown"


@pytest.mark.parametrize("countdown", [0, 30])
def test_arming_is_refused_while_going_off_or_counting_down(countdown):
    alarm, _ = make()
    arm(alarm, "home", countdown=countdown)
    alarm.sensor_changed("front", True)
    with pytest.raises(AlarmError):
        arm(alarm, "away")


@pytest.mark.parametrize(("down", "state"), [(5, "countdown"), (500, "triggered")])
def test_a_restart_resumes_the_countdown(down, state):
    alarm, clock = make()
    arm(alarm, "home", countdown=30)
    alarm.sensor_changed("front", True)
    clock.advance(20)
    alarm.stop()
    saved = Snapshot.from_dict({**alarm.snapshot.as_dict(), "from_a_newer_version": 1})

    clock.advance(down)
    second, _ = make(clock, saved)
    clock.advance(0)
    assert second.snapshot.state == state
    clock.advance(5)
    assert second.snapshot.state == "triggered"


def test_switching_from_away_to_home_while_leaving_arms_at_once():
    alarm, clock = make()
    arm(alarm, "away")
    clock.advance(10)
    arm(alarm, "home")
    assert (alarm.snapshot.state, alarm.snapshot.ends_at) == ("armed", None)
    alarm.sensor_changed("front", True)
    clock.advance(29)
    assert alarm.snapshot.state == "countdown"
    clock.advance(1)
    assert alarm.snapshot.state == "triggered"


def test_switching_from_home_to_away_gives_time_to_leave_once():
    alarm, clock = make()
    arm(alarm, "home")
    arm(alarm, "away")
    assert alarm.snapshot.state == "leaving"
    clock.advance(30)
    arm(alarm, "away")
    clock.advance(30)
    assert alarm.snapshot.state == "armed"
    arm(alarm, "away")
    assert alarm.snapshot.state == "armed"


def test_switching_to_away_without_time_to_leave_stays_armed():
    alarm, _ = make()
    arm(alarm, "home")
    arm(alarm, "away", 0)
    assert (alarm.snapshot.state, alarm.snapshot.mode) == ("armed", "away")


def test_the_history_gets_every_step():
    alarm, clock = make()
    arm(alarm, "away", 10)
    clock.advance(10)
    alarm.sensor_changed("front", True)
    alarm.sensor_changed("front", True)
    alarm.sensor_changed("front", False)
    clock.advance(30)
    alarm.disarm("Alex")
    assert clock.events == [
        ("leaving", None),
        ("armed", None),
        ("sensor_open", "front"),
        ("countdown", "front"),
        ("sensor_closed", "front"),
        ("triggered", "front"),
        ("disarmed", None),
    ]


def test_every_countdown_has_its_own_name():
    alarm, clock = make()
    seen = set()
    for _ in range(2):
        arm(alarm, "home")
        assert alarm.snapshot.incident is None
        alarm.sensor_changed("front", True)
        incident = alarm.snapshot.incident
        clock.advance(30)
        assert (alarm.snapshot.state, alarm.snapshot.incident) == ("triggered", incident)
        seen.add(incident)
        alarm.disarm()
        alarm.sensor_changed("front", False)
    assert len(seen) == 2
