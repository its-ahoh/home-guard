# Home Guard

A home alarm that runs on your own machine. It watches the doors and windows you have in
[Home Assistant](https://www.home-assistant.io), sounds a siren on your HomePods, and appears in
Apple Home as a security system.

```mermaid
flowchart LR
  S["Door and window sensors<br/>ecobee, Matter, Thread, Zigbee"] --> HA["Home Assistant<br/>(required)"]
  HA --> C["Home Guard core"]
  C --> W["Web app<br/>phones and tablets"]
  C --> H["Apple Home<br/>arm, disarm, notifications"]
  C --> P["HomePods<br/>chime and siren"]
```

<p>
  <img src="docs/armed.png" width="19%" alt="Armed, with buttons for Disarm, Home and Away">
  <img src="docs/countdown.png" width="19%" alt="A door opened: 25 seconds until the alarm">
  <img src="docs/sensors.png" width="19%" alt="Doors, movement and people for each room">
  <img src="docs/choose-sensors.png" width="19%" alt="Choosing the sensors for Home and Away">
  <img src="docs/sounds.png" width="19%" alt="Choosing the countdown chime">
</p>

## What it does

- **Arm** as Home or Away, from the web app, the Home app or Siri. Both watch every door and
  window. Away gives you time to leave first; Home arms at once.
- **Countdown** when a door or window opens while armed. Disarm in time, or the siren starts.
- **Disarm** with one tap on your own phone, or with a PIN on a shared screen such as a wall tablet.
- **Movement and occupancy sensors**, and cameras that report movement, only count in Away unless you choose otherwise
  (Home Assistant integration only).

## What you need

- Home Assistant, with your door and window sensors in it
- A machine that is always on, for the core: a NAS, a Raspberry Pi or a mini PC. The one running Home
  Assistant is fine.
- For Apple Home: an iPhone or iPad, and a home hub (HomePod or Apple TV) for use away from home
- For the siren: a HomePod or another AirPlay speaker

## Get started

Follow [core/README.md](core/README.md). It covers installing the core, connecting Home Assistant and
pairing your phone.

**Status:** early version. Don't rely on it as your only alarm.

## Home Assistant integration (new, in progress)

Home Guard is becoming a Home Assistant integration, so that it needs no Docker container of its own. It does what the
core does, on a page of its own in Home Assistant.

1. Copy `custom_components/home_guard` into the `custom_components` folder next to Home Assistant's
   `configuration.yaml`, and restart Home Assistant. It needs version 2026.10 or newer.
2. Settings > Devices & services > Add integration > Home Guard.
3. Open **Home Guard** in the sidebar and name your home. Under Settings, test the speakers and phones, and set up
   Apple Home.

People sign in with their Home Assistant account. Each account has a role, checked for everything it does:

| Role | Can |
| --- | --- |
| Owner | Everything. Administrators of Home Assistant start as owners. |
| Member | Arm, and disarm with one tap |
| Shared screen | Arm, and disarm with a PIN. For a tablet on the wall, with an account of its own. |

- An administrator of Home Assistant can change everything there, whatever the role. Use normal accounts for members and
  shared screens.
- Phone alerts go to phones with the Home Assistant app. They name the door and have a Disarm button. Away from home, the
  page and that button need remote access to Home Assistant.
- The Home app and automations of Home Assistant arm and disarm without a PIN.
- When both this and the core run, arm only one of them, and switch off Security Countdown under Doors and windows in the
  core.

To run its tests, with Python 3.14.2 or newer:

```bash
pip install pytest-homeassistant-custom-component pyatv==0.18.0 "srptools<2" home-assistant-frontend
pytest
```

## Folders

| Folder | What it is |
| --- | --- |
| `core/` | The alarm, its local API and the HomeKit accessory (TypeScript, Node.js) |
| `core/web/` | The web app, served by the core (plain HTML and JavaScript, no build step) |
| `custom_components/home_guard/` | The Home Assistant integration (Python) |
| `app/` | An Expo (React Native) app. Paused, and behind the core; use the web app |

## License

[Apache License 2.0](LICENSE). Copyright 2026 its-ahoh and the Home Guard contributors.

The sounds are made by the scripts in `sounds/` and `core/sounds/`, and have the same license.
