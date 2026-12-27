"""Names and default settings."""

DOMAIN = "home_guard"

CONF_LEAVE_SECONDS = "leave_seconds"
CONF_COUNTDOWN_SECONDS = "countdown_seconds"
CONF_SENSORS_OFF = "sensors_off"
CONF_SPEAKERS = "speakers"
CONF_SPEAKERS_OFF = "speakers_off"
CONF_SPEAKERS_ON = "speakers_on"
CONF_COUNTDOWN_SOUND = "countdown_sound"
CONF_COUNTDOWN_VOLUME = "countdown_volume"
CONF_ALARM_SOUND = "alarm_sound"
CONF_ALARM_VOLUME = "alarm_volume"

MAX_SECONDS = 600

# Files in sounds/, made by core/sounds/make.py: <countdown or alarm>-<id>.wav
COUNTDOWN_SOUNDS = ["bells", "marimba", "harp", "ping"]
ALARM_SOUNDS = ["mixed", "wail", "twotone", "beeps"]

DEFAULTS = {
    CONF_LEAVE_SECONDS: 60,
    CONF_COUNTDOWN_SECONDS: 30,
    CONF_SENSORS_OFF: [],
    CONF_SPEAKERS_OFF: [],
    CONF_SPEAKERS_ON: [],
    CONF_COUNTDOWN_SOUND: "bells",
    # The chime is quiet, but heard in the same room
    CONF_COUNTDOWN_VOLUME: 25,
    CONF_ALARM_SOUND: "mixed",
    CONF_ALARM_VOLUME: 100,
}

# Test plays the chime this much louder, so it isn't missed
TEST_LOUDER = 15

# What Home Assistant calls a door or window. ecobee contact sensors are "opening".
DOOR_CLASSES = ["door", "window", "garage_door", "opening"]
