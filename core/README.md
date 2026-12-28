# Home Guard core

The alarm itself, plus the web app it serves on port 8580. It reads doors and windows live from
Home Assistant, which is required.

```mermaid
stateDiagram-v2
  [*] --> Disarmed
  Disarmed --> Leaving: arm Away
  Disarmed --> Armed: arm Home
  Leaving --> Armed: exit delay ends
  Armed --> Countdown: a door or window opens
  Countdown --> Alarm: countdown ends
  Leaving --> Disarmed: disarm
  Armed --> Disarmed: disarm
  Countdown --> Disarmed: disarm
  Alarm --> Disarmed: disarm
```

## 1. Install and start

**Docker**, for Linux or a NAS. Make a folder with this `docker-compose.yml` in it:

```yaml
services:
  home-guard-core:
    image: ghcr.io/its-ahoh/home-guard:latest
    pull_policy: always
    container_name: home-guard-core
    network_mode: host
    restart: unless-stopped
    volumes:
      - ./data:/data
```

Then run this in the folder. The first start creates your own settings in `data`.

```bash
docker compose up -d
```

To update, run the same command again. It downloads the newest version and keeps `data`.

No Home Assistant yet? Use [docker-compose.yml](docker-compose.yml) from this folder and run
`docker compose --profile with-ha up -d`. It starts Home Assistant too, on port 8123.

<details>
<summary>Synology, without a command line</summary>

Needs DSM 7.2 or newer with Container Manager.

1. In File Station, make the folder `docker/home-guard`, and an empty folder `data` in it. Container Manager doesn't
   create `data` by itself.
2. In Container Manager: Project > Create. Choose the folder `docker/home-guard`, choose to create a
   `docker-compose.yml`, and paste the text above. Finish the wizard.
3. The code to pair your first phone is in the container's log.

To update: Project > your project > Action > Stop, then Action > Build. Your settings and pairings are in `data`, so
keep that folder.

**Installed before by copying the `core/` folder?** Stop the project, open its YAML tab, and replace the lines
`build: .` and `pull_policy: build` with the `image` and `pull_policy` lines above. Save, then Action > Build. Your
settings stay.

</details>

<details>
<summary>From the source code</summary>

Run these in the `core/` folder. With Node.js 20 or newer, on any machine:

```bash
npm install
npm run dev
```

Or build the image yourself and start it:

```bash
docker build -t ghcr.io/its-ahoh/home-guard .
docker compose up -d --pull never
```

A tag such as `core-v0.2.0` makes GitHub publish the image for Intel and ARM.

</details>

## 2. Pair your phone

1. Open `http://<address of the core>:8580` on your phone, on the same network as the core.
2. Enter the code from the core's log: the line "Code to pair your first phone". It works for one phone. That phone
   becomes the owner.
3. Name your home, set the exit delay and entry countdown, then connect Home Assistant (step 3).
4. Share > Add to Home Screen.

Only an owner can add devices and change settings. On an owner's phone, open Settings > Devices > Add device,
then scan the QR code with the new device. The code works for 10 minutes and for one device. Keep it private.

| Device | Arm | Disarm | Add devices, change settings |
| --- | --- | --- | --- |
| Member's phone | yes | one tap | no |
| Shared screen, such as a wall tablet | yes | with a PIN | no |
| Owner's phone | yes | one tap | yes |

To rename a device or change its role, tap it in the same list. Only an owner can make someone else an owner. When
the only owner steps down or unpairs, they choose the next owner from a list of members. Members can rename their own
device in Settings. Shared screens need a PIN: add one for each person in Settings > PINs. A PIN can
work forever or expire, for example after a month for a guest.

When you update from a version without owners, the personal device that was paired first becomes the owner.

<details>
<summary>From a command line, or if you lost the owner's phone</summary>

```bash
npm run cli -- add-device "My iPhone" --owner
npm run cli -- add-device "Hall iPad" --shared
npm run cli -- add-user Alex 2468
```

With Docker, replace `npm run cli --` with `docker compose run --rm home-guard-core node dist/cli.js`.

</details>

## 3. Connect Home Assistant

1. In Home Assistant: your profile > Security > Long-lived access tokens > Create token.
2. In the Home Guard web app, on an owner's phone: Settings > Home Assistant. Enter the address and the token.

Every door, window, garage door and opening sensor is then found and watched
(`binary_sensor` entities with those device classes). Switch one off in Settings > Doors and windows.

<details>
<summary>ecobee door and window sensors</summary>

The ecobee cloud integration does not include them. Use Home Assistant's *HomeKit Device* integration,
which is local. An ecobee pairs with one HomeKit controller at a time, so:

1. Remove the ecobee from the Home app.
2. On the thermostat, turn on HomeKit pairing.
3. In Home Assistant: Settings > Devices & services, add the discovered ecobee with the code on its screen.
4. To see it in the Home app again, add Home Assistant's *HomeKit Bridge* integration.

Home Assistant in Docker on a Mac can't discover HomeKit devices. Run it in a virtual machine there.

</details>

## 4. Add it to Apple Home

On an owner's phone, open Settings > Apple Home in the web app and scan its code in the Home app: + > Add Accessory.
Then arm and disarm from the Home app or with Siri. This also works away from home if
you have a home hub (HomePod or Apple TV).

For alerts on your phone, turn on notifications in the Home app for both accessories:

- **Security Countdown** opens when a door or window opens while armed, so you can disarm in time. It stays closed when
  the alarm is off.
- **Home Guard** tells you when the alarm goes off.

These can't say which door it was. For that, let Home Assistant send the alerts:

1. Install the Home Assistant app on the phone, sign in at home and allow notifications.
2. In the web app, open Settings > Phone alerts and press Test. Every phone with the app gets alerts unless you switch it off.

You get an alert with the name of the door when the countdown starts and when the alarm goes off. The second one also
sounds on a muted phone, if you allow critical alerts. The text goes through Home Assistant's push service and Apple or Google.

## 5. Siren on HomePods (optional)

Works with any AirPlay speaker. No Apple Music needed.

1. In the Home app: Home Settings > Speakers & TV > Anyone On the Same Network, with Require Password off.
2. Without Docker, install [pyatv](https://pyatv.dev): `pip3 install pyatv==0.18.0 srptools==1.0.1`. The Docker image includes it.
HomePods are found and used by themselves. In Settings > Siren and speakers, switch off the ones you don't want, or
switch on other AirPlay speakers. Test plays the countdown chime a bit louder, or says what is wrong.

A soft chime plays during the countdown as a reminder to disarm, and the siren during the alarm. Choose both sounds, and
how loud they are, on the same page. The siren starts out at full volume. Afterwards the speakers go back to the volume
they had before.

`sounds/make.py` makes the sounds.

## How it behaves

- The countdown and exit delay are set in Settings > Alarm timing, and the name at the top in
  Settings > Home Info. A countdown of 0 starts the siren at once.
- Only Away has an exit delay. Home arms at once.
- Switching from Home to Away starts the exit delay. On a shared screen it doesn't, because that would
  pause the alarm without a PIN: disarm first, then arm Away.
- Openings while Leaving are ignored. A door already open when you arm is ignored until it closes.
- If a sensor or Home Assistant stops responding, the web app shows a warning and the alarm stays quiet. If a
  door is open when the connection returns while Armed, the countdown starts.
- Five wrong PINs in 5 minutes block PIN entry for 1 minute.
- A restart during a countdown resumes it.

## Your data

Everything private is in `core/data/`: settings, pairing links, the Home Assistant token, hashed PINs, the
HomeKit pairing and history. Git ignores this folder. Back it up, and don't share it.

The web app uses plain HTTP, so keep port 8580 on your home network and don't open it to the internet.

## Develop

```bash
npm test
npm run typecheck
```
