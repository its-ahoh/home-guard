# Home Guard

A home alarm for [Home Assistant](https://www.home-assistant.io). It watches your doors, windows and movement sensors,
sounds a siren on your HomePods, and appears in Apple Home as a security system. It runs in your own home, without a
cloud service or a subscription.

<p>
  <img src="docs/armed.png" width="19%" alt="Armed, with buttons for Disarm, Home and Away">
  <img src="docs/countdown.png" width="19%" alt="A door opened: 25 seconds until the alarm">
  <img src="docs/sensors.png" width="19%" alt="Doors, movement and people for each room">
  <img src="docs/choose-sensors.png" width="19%" alt="Choosing the sensors for Home and Away">
  <img src="docs/sounds.png" width="19%" alt="Choosing the countdown chime">
</p>

## What it does

- **Arm** as Home or Away, from its page in Home Assistant, the Home app or Siri. Away gives you time to leave first;
  Home arms at once.
- **Countdown** when a door or window opens while armed. The chime gets faster until the time is up. Disarm in time, or
  the siren starts.
- **Disarm** with one tap on your own phone, or with a PIN on a shared screen such as a wall tablet.
- **Choose the sensors** for Home and for Away. Movement and occupancy sensors, and cameras that report movement, only
  count in Away unless you choose otherwise.
- **Speakers keep their own volume.** It is saved before a sound plays and put back afterwards, also when Home Assistant
  stopped in between. For a speaker that doesn't tell its volume, you can choose the volume it gets afterwards.
- **Phone alerts** that name the door and have a Disarm button.

**Status:** early version. Don't rely on it as your only alarm.

## What you need

- Home Assistant 2026.10 or newer, with your sensors in it
- For the siren: a HomePod or another AirPlay speaker
- For phone alerts: the Home Assistant app
- For Apple Home: an iPhone or iPad, and a home hub (HomePod or Apple TV) for use away from home

## Install

1. Click this button. It opens Home Guard in the Marketplace of your Home Assistant:

   [![Open Home Guard in the Marketplace](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=its-ahoh&repository=home-guard&category=integration)

   Or go to Settings > **Marketplace** > **Add from link**, and enter `its-ahoh/home-guard`. Home Assistant asks you to
   connect a GitHub account first, because Home Guard is not in its catalog yet.
2. Choose **Install**. Restart Home Assistant if it asks for it.
3. Settings > Devices & services > Add integration > **Home Guard**.
4. Open **Home Guard** in the sidebar and name your home. Under Settings, test the speakers and phones, and set up Apple
   Home. The code for the Home app is in the "HomeKit Pairing" notification of Home Assistant.

The Marketplace is part of Home Assistant 2026.11 and newer. On 2026.10, use [HACS](https://hacs.xyz) > **Custom
repositories** instead, with the type **Integration**.

By hand: copy `custom_components/home_guard` into the `custom_components` folder next to Home Assistant's
`configuration.yaml`, restart, and go on with step 3.

## People and roles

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

## Folders

| Folder | What it is |
| --- | --- |
| `custom_components/home_guard/` | The Home Assistant integration (Python) |
| `tests/` | Its tests |
| `sounds/` | The script that makes its sounds |
| `core/` | The older version, a Docker container of its own (TypeScript). See [core/README.md](core/README.md) |
| `app/` | An Expo (React Native) app for the older version. Paused |

If you run both versions, arm only one of them, and switch off Security Countdown under Doors and windows in the older
one.

To run its tests, with Python 3.14.2 or newer:

```bash
pip install pytest-homeassistant-custom-component pyatv==0.18.0 "srptools<2" home-assistant-frontend
pytest
```

## License

[Apache License 2.0](LICENSE). Copyright 2026 its-ahoh and the Home Guard contributors.

The sounds are made by the scripts in `sounds/` and `core/sounds/`, and have the same license.
