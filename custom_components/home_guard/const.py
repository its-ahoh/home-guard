"""Names and default settings."""

DOMAIN = "home_guard"
STATIC_URL = f"/{DOMAIN}_static"
PANEL_URL = "home-guard"

# Settings, kept in the options of the config entry
CONF_HOME_NAME = "home_name"
CONF_LEAVE_SECONDS = "leave_seconds"
CONF_COUNTDOWN_SECONDS = "countdown_seconds"
CONF_SENSORS_OFF = "sensors_off"  # in both modes; replaced by the next two
CONF_SENSORS_HOME = "sensors_home"  # sensor: on or off, for those that differ from the default
CONF_SENSORS_AWAY = "sensors_away"
CONF_SPEAKERS_OFF = "speakers_off"
CONF_SPEAKERS_ON = "speakers_on"
CONF_SPEAKER_WAYS = "speaker_ways"  # AirPlay speaker: its media player, when that was chosen to play
CONF_SPEAKER_VOLUMES = "speaker_volumes"  # speaker: its normal volume, for one that does not tell it
CONF_PHONES_OFF = "phones_off"
CONF_COUNTDOWN_SOUND = "countdown_sound"
CONF_COUNTDOWN_VOLUME = "countdown_volume"
CONF_ALARM_SOUND = "alarm_sound"
CONF_ALARM_VOLUME = "alarm_volume"

MAX_SECONDS = 600
MAX_NAME = 40

# Files in sounds/, made by sounds/make.py: <countdown or alarm>-<id>.wav, and notes-<id>.wav for chime.py
COUNTDOWN_SOUNDS = {
    "bells": "Bells",
    "marimba": "Marimba",
    "harp": "Harp",
    "ping": "Ping",
    "musicbox": "Music box",
    "clock": "Clock",
    "heartbeat": "Heartbeat",
    "sonar": "Sonar",
}
ALARM_SOUNDS = {
    "mixed": "Mixed",
    "wail": "Wail",
    "twotone": "Two-tone",
    "beeps": "Beeps",
    "yelp": "Yelp",
    "horn": "Air horn",
    "buzzer": "Buzzer",
    "laser": "Laser",
}

DEFAULTS = {
    CONF_HOME_NAME: "",
    CONF_LEAVE_SECONDS: 60,
    CONF_COUNTDOWN_SECONDS: 30,
    CONF_SENSORS_OFF: [],
    CONF_SENSORS_HOME: {},
    CONF_SENSORS_AWAY: {},
    CONF_SPEAKERS_OFF: [],
    CONF_SPEAKERS_ON: [],
    CONF_SPEAKER_WAYS: {},
    CONF_SPEAKER_VOLUMES: {},
    CONF_PHONES_OFF: [],
    CONF_COUNTDOWN_SOUND: "bells",
    # The chime is quiet, but heard in the same room
    CONF_COUNTDOWN_VOLUME: 25,
    CONF_ALARM_SOUND: "mixed",
    CONF_ALARM_VOLUME: 100,
}

# Test plays the chime this much louder, so it isn't missed
TEST_LOUDER = 15

DOOR = "door"
MOTION = "motion"
OCCUPANCY = "occupancy"
# Home Assistant's device classes. ecobee contact sensors are "opening".
KINDS = {
    "door": DOOR,
    "window": DOOR,
    "garage_door": DOOR,
    "opening": DOOR,
    "motion": MOTION,
    "occupancy": OCCUPANCY,
}
