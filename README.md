# Home Guard

A home alarm for [Home Assistant](https://www.home-assistant.io). It watches your doors, windows and movement sensors,
sounds a siren on your HomePods and other speakers, and appears in Apple Home as a security system. It runs in your own home, without a
cloud service or a subscription.

https://github.com/user-attachments/assets/8d369b2d-1a46-4d1a-9d59-9c00706f4621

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
- For the siren: a HomePod or another speaker, see [What works with it](#what-works-with-it)
- For phone alerts: the Home Assistant app
- For Apple Home: an iPhone or iPad, and a home hub (HomePod or Apple TV) for use away from home

## What works with it

**Only HomePods were tried for real.** We don't have a Google Nest, Sonos or any other brand of speaker. For those, only
automatic tests with a pretend speaker were run, so they may not work. If you use one, press Test and listen before you
rely on it.

| Siren and chime on | | |
| --- | --- | --- |
| HomePod | ✅ Works | On from the start |
| Other AirPlay speakers | 🟡 Never tried on a real one | |
| Google Home, Nest and Chromecast | 🟡 Never tried on a real one | With the Google Cast integration of Home Assistant |
| Sonos, DLNA, TVs and other media players of Home Assistant | 🟡 Never tried on a real one | If they can play a sound file |
| Amazon Echo | ❌ Not yet | It usually can't play a sound of its own choice |

| Arm and disarm from | | |
| --- | --- | --- |
| Its page in Home Assistant, on a phone, tablet or computer | ✅ Works | |
| Apple Home and Siri | ✅ Works | Set it up under Settings > Apple Home |
| Google Home | 🟡 Not tested yet | [Set it up](#google-home) through Home Assistant |

**Do you have one of the 🟡 ones? Please [tell us](https://github.com/its-ahoh/home-guard/issues) whether it works**, with the
brand and model. Problems are just as welcome.

Good to know about speakers:

- Switch them on under Settings > Siren and speakers, and press Test.
- A speaker that can play in two ways, such as a Sonos with AirPlay, is listed once. It uses AirPlay, unless you choose the
  other way under it. Not every integration tells enough to see that it is the same speaker. Then it is listed twice:
  switch on only one of the two.
- A speaker that isn't AirPlay fetches the sound from Home Assistant, so it has to reach the address under Settings >
  System > Network.
- Groups made in Home Assistant aren't listed, as they can't give each speaker its own volume back. Switch on the
  speakers in them instead.
- Music that was playing doesn't start again after a sound.

## Install

1. In Home Assistant, go to Settings > **Marketplace** and search for **Home Guard**. Or click this button:

   [![Open Home Guard in the Marketplace](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=its-ahoh&repository=home-guard&category=integration)
2. Choose **Install**. Restart Home Assistant if it asks for it.
3. Settings > Devices & services > Add integration > **Home Guard**.
4. Open **Home Guard** in the sidebar and name your home. Under Settings, test the speakers and phones, and set up Apple
   Home. The code for the Home app is in the "HomeKit Pairing" notification of Home Assistant.

The Marketplace is part of Home Assistant 2026.11 and newer. On 2026.10, search for **Home
Guard** in [HACS](https://hacs.xyz) instead.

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

## Google Home

Home Assistant can show Home Guard in the Google Home app. We haven't tested this with a real one yet.

1. Connect Home Assistant to [Google Assistant](https://www.home-assistant.io/integrations/google_assistant/), and expose
   the alarm of Home Guard.
2. Set a PIN there with 4 to 8 digits (`secure_devices_pin`). Google asks for it when you disarm.
3. Add the same PIN in Home Guard under Settings > PINs. Without it, Home Guard can refuse to disarm.

Google doesn't ask for a PIN when you arm.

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

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules and how to run the
tests.

## License

[Apache License 2.0](LICENSE). Copyright 2026 its-ahoh and the Home Guard contributors.

The sounds are made by the scripts in `sounds/` and `core/sounds/`, and have the same license.
