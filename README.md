# Home Control

Home Control is a VM-hosted dashboard for your phone or desktop browser. Each room lists its own controls. The server reads configured Home Assistant entities and calls configured actions using its own credentials.

## Try the demo

Requires Node.js 24 or newer. There are no npm dependencies.

```sh
HOME_CONTROL_DEMO=1 node --env-file-if-exists=.env server.mjs
```

In PowerShell, set `$env:HOME_CONTROL_DEMO = '1'` before running `node --env-file-if-exists=.env server.mjs`. Open http://localhost:8080. The demo PIN is `2468`. Office and Kitchen use simulated device states and a sample recipe.

## Configure the VM

1. Copy `config.example.json` to `config.json` and replace the placeholder entity IDs and script names. Remove any cards you do not want.
2. Copy `.env.example` to `.env`. Set `HA_URL`, `HOME_CONTROL_HA_INTEGRATION_TOKEN`, and your own `HOME_CONTROL_PIN`. Install [Home Control Permissions](https://github.com/thwena/ha-home-control) in Home Assistant and use its dedicated credential. Keep both config and credentials on the VM.
3. Set `HOME_CONTROL_ORIGIN` to the exact browser origin, including the port if applicable. Use an internal HTTPS reverse proxy for live use. Bind the backend to loopback if the proxy runs on the same VM. Otherwise, bind it to an internal interface and restrict access to the proxy.
4. Run `node --env-file-if-exists=.env server.mjs` or build the container. For the container, set `HOST=0.0.0.0`, mount the config read-only at `/app/config.json`, and pass the environment separately. Example with a reverse proxy on the same VM:

```sh
docker build -t home-control .
docker run -d --name home-control --restart unless-stopped \
  --env-file .env -e HOST=0.0.0.0 -p 127.0.0.1:8080:8080 \
  -v /opt/home-control/data:/data \
  --mount type=bind,src="$(pwd)/config.json",dst=/app/config.json,readonly home-control
```

The landing controls require a paired browser. Place the app on the trusted LAN or behind your internal access policy. The secondary controls page uses a room-scoped, five-minute browser session. The Lock controls button revokes it immediately. Garage, door lock and script actions require confirmation. PIN attempts are throttled across the server. Run a single instance because sessions and rate limits are kept in memory.

## Room controls

| Card | Configuration |
| --- | --- |
| Lights and audio | Set the Home Assistant entity and the allowed actions. Audio controls the configured media player. |
| Front door and garage | Use the `lock.*` and `cover.*` entities. Their state and actions are automatically PIN-protected. |
| Desktop PC | Point the Wake PC card at your existing Wake-on-LAN script. The sample has a single power-on action. |
| Home Display | Point the two actions at HA scripts that call your existing Home Display integration. The dashboard lock and the Home Display lock are separate controls. |
| Kitchen recipes | Enable `recipes` in the room and set `MEALIE_URL` and `MEALIE_TOKEN`. Use a token for a Mealie account with the minimum permissions it needs to read recipes. Home Control only sends recipe GET requests. |

Set a card's `private` field to protect it, an action's `private` field to protect that action, or `confirm` to require confirmation. Rooms and cards are edited on the VM and loaded at startup. Home Assistant state is refreshed every three seconds while the dashboard is visible. `GET /healthz` checks whether the server is running.

Run `node --test` to verify the demo and mock integration flows.

## Deploy the Debian VM with Ansible

From the project checkout on your Ansible controller, copy the sample files:

```sh
cp ansible/vars.example.yml ansible/vars.yml
cp config.example.json config.json
ansible-galaxy collection install -r ansible/requirements.yml
ansible-vault create ansible/vault.yml
```

The tracked inventory contains the Home Control VM entry. For a different VM, copy the sample to a separate inventory file and pass that file with `-i`. Set the browser URL and HA URL in `ansible/vars.yml`. Put `home_control_integration_token` and `home_control_pin` in the Vault file. Set `home_control_room_pins` in Vault to assign individual PINs (for example, `{ office: '0426', bedroom: '7318' }`). Use room IDs and quote each PIN as a 4–12 digit string to preserve leading zeroes. Rooms without an override use `home_control_pin` if set. For manual deployments, set `HOME_CONTROL_ROOM_PINS` to the equivalent JSON object. For Mealie, set `home_control_mealie_url` in the vars file and `home_control_mealie_token` in Vault. Configure room entities and action targets in `config.json`.

```sh
ansible-playbook -i ansible/inventory.yml ansible/deploy.yml \
  -e @ansible/vars.yml -e @ansible/vault.yml --ask-vault-pass
```

The playbook installs Docker, builds the checked-out version, validates the room configuration before applying it, starts the container, and checks the room API. Re-running it reuses the existing image when sources are unchanged. Leave the loopback bind for a proxy running on the VM. For a proxy on another host, set `home_control_bind` to the VM's internal IPv4 address and allow the proxy to reach that port in your firewall. Use `--ask-become-pass` if sudo requires a password.

## What Home Control can do in Home Assistant

The room file is the application allowlist. It declares the entities Home Control can read and the exact actions it can send. Each action has a fixed target and service. A browser cannot supply a target or choose a different service. Use HA scripts for multi-step operations such as waking the PC or operating Home Display, and expose only the scripts each room needs.

[Home Control Permissions](https://github.com/thwena/ha-home-control) enforces its own state and action allowlists in Home Assistant. Set the Home Assistant base URL as usual and use the integration credential in Vault. A Home Assistant long-lived access token is unnecessary. An entity or action must appear in both the HA integration configuration and the Home Control room configuration before the dashboard can use it.



## Pair a browser

Live mode requires enrollment before a browser can read rooms or send commands. Serve the app through your internal HTTPS proxy and set the exact HTTPS origin in the deployment variables. Generate a code on the VM:

```sh
sudo docker exec home-control node devices.mjs pair "Kitchen tablet"
```

Open Home Control in that browser and enter the code within ten minutes. A code can enroll one browser. Pair other browsers separately. The browser remembers pairing for up to one year, including across reboots. Enrollment persists across container replacement when you keep the same data directory. Browser data clearing, expired enrollment, or revocation requires a fresh code. The Office PIN still expires independently.

```sh
sudo docker exec home-control node devices.mjs list
sudo docker exec home-control node devices.mjs revoke DEVICE_ID
```

For a native Node deployment, run the same commands without `sudo docker exec home-control`, from the same directory as the server, using `node --env-file-if-exists=.env devices.mjs`. For a manual container deployment, add a persistent bind mount to `/data`. Create its host directory with UID and GID 1000 and mode 0700. The Ansible playbook creates and mounts this directory automatically. Demo mode bypasses enrollment and uses simulated devices.

## Direct Home Display buttons

Add named display targets to the top-level `displays` map and assign a target to a card:

```yaml
displays:
  office-pi:
    label: Office Pi
    url: https://rpidisplay.thwena.com
rooms:
  - id: office
    name: Office
    cards:
      - label: Home Display
        kind: display
        module: home-display
        display: office-pi
        actions:
          - id: lock-display
            label: Lock
            command: lock
          - id: unlock-display
            label: Unlock
            command: unlock
          - id: landing-view
            label: Landing View
            command: select
            layout: Landing View
```

The app configuration is JSON; the YAML example shows its structure. Put credentials
in the server environment as `HOME_CONTROL_DISPLAY_CREDENTIALS` (a JSON object keyed
by display ID), or put this mapping in Ansible Vault as
`home_control_display_credentials`:

```yaml
home_control_display_credentials:
  office-pi:
    control_token: "the Home Display control token"
    unlock_token: "the separate display_unlock token"
```

Use each credential only when its commands are configured. Direct unlock always
requires the dashboard PIN and confirmation. Enable remote unlock on Home Display
and wake the display first if it is asleep. The display URL requires HTTPS outside
loopback. Current commands are lock, unlock, select, auto, blank, and restore.
An existing HA card can omit `module` and continue using its existing actions.
A button calls one configured action. Use an HA script for a cross-device sequence.

## Edit rooms from the browser

Set `HOME_CONTROL_EDITOR_PASSWORD` (or Vault key `home_control_editor_password`)
to a separate password of at least 16 characters. In a paired browser, open
**Edit rooms** and sign in. Add cards and buttons by integration and target,
reorder them, and save. HA actions still need the corresponding grant in Home
Control Permissions. Saving a room clears existing protected-control PIN sessions.

Inventory rooms are the initial configuration. After the first editor save,
the server uses the room override stored next to the device database
(`/data/rooms.json` in Docker, with a separate demo file). This persists across
redeploys. Display targets and credentials still come from deployment configuration.
Back up the data directory to keep both pairing and room edits. To return to
inventory-managed rooms, stop the service and move the room override out of
the data directory before restarting.

## LED light colors

In **Edit rooms**, add a Home Assistant button with action `light.turn_on`
and select **Color picker with Apply button** under **Light control**. Use a
color-capable `light.*` entity. The layout configuration equivalent is
`"input": "color"` on that action. Changing the picker selects a color locally.
Press the button to send it and turn the light on.

Install Home Control Permissions 0.3.2 or later and grant `light.turn_on`
for the same light. The broker accepts RGB for that one approved entity.

## Mealie module

Enable **Show recipes** on a room in **Edit rooms** and configure the Mealie URL and token. The module searches and displays recipes without changing them. Existing rooms with `recipes: true` continue to work.

## Master dashboard and room kiosks

Open the root URL for the master dashboard with room tabs and **Edit rooms**,
or open `/room/<room-id>` for a dedicated room kiosk. A room pairing only
allows that room, including its API. The master and room URLs have separate
pairings, even in the same browser. Existing pairings retain master access
during upgrade. Use `node devices.mjs list` and `revoke DEVICE_ID` to remove
old test enrollments when needed.

Generate a code and enter it on the matching URL:

```sh
# https://home-control.thwena.com/
sudo docker exec home-control node devices.mjs pair "Master browser"

# https://home-control.thwena.com/room/office
sudo docker exec home-control node devices.mjs pair "Office kiosk" --room office
```

## Brightness and room presets

For a dimmable light, set an action to `light.turn_on` and choose
**Brightness slider** in **Edit rooms**. Home Control Permissions 0.3.7
provides brightness using the existing state-read and `light.turn_on`
grants. The slider applies on **Set brightness** and accepts 1–100%.

Create a named scene or script in Home Assistant for each preset, then put
its entity on a room action using `scene.turn_on` or `script.turn_on`.
For example, a Kitchen **Cooking** scene can set task lights to bright white,
and **Evening** can dim them. Grant the exact action and entity in Home Control
Permissions. Script buttons retain the existing PIN and confirmation rules.

### Kitchen groceries

Keep the existing recipe token in `MEALIE_TOKEN`. Set `MEALIE_GROCERY_TOKEN`
separately, or set `home_control_mealie_grocery_token` in Ansible Vault. Use a
dedicated non-admin Mealie account in the household that owns the list, with
only the permissions needed to use that list. Home Control keeps that token
server-side and allows writes only to the list selected for the paired room.

In **Edit rooms → Kitchen**, choose a **Mealie grocery list** and save. The
grocery card appears on the Kitchen tab and the paired Kitchen room page.
Keep **Show recipes** enabled for the recipe detail's **Add ingredients to
grocery list** button. Mealie owns the list and Home Control refreshes it
while the dashboard is visible. Open **Checked items** to undo a check-off.

### Music Assistant

Install Home Control Permissions 0.3.8 or later. Identify the Pi’s Music Assistant
`media_player.*` entity in Home Assistant. Confirm the player provider is
Squeezelite or Slimproto and verify that playing on it reaches the Pi, especially
if another player has the same name. Set that entity in the HA playback
automation and pre-roll script before enabling the controls.

Grant state reads and the playback actions you need for that exact entity in
Home Control Permissions. In **Edit rooms**, select **Kitchen**, choose
**Add music card**, and set its HA entity. Remove any step buttons you do not
want exposed. Unsupported controls are hidden using the player's feature flags.

To add a favorite, add a button to the music card with action
`media_player.play_media` and a Music Assistant URI such as
`library://playlist/42`. For the Living Room TV, optionally enable **Wake Living
Room TV before playback** and grant `script.turn_on` on
`script.living_room_play_music_with_preroll`. The integration passes only the
configured media URI and uses the script's default settle time. Use the existing paired Kitchen kiosk at `/room/kitchen`. The card controls
the Living Room player and TV from the Kitchen dashboard.

For the Kitchen music card, optionally enter the Music Assistant group’s HA
entity in **Whole house group entity ID**. Grant the group the same state and
playback permissions you want available to the Kitchen. The output selector
starts on **Living Room** when you open the room. **Whole house** routes
favorites and transport controls to the group and skips the Living Room TV
pre-roll.

#### Browse the Music Assistant library

With Home Control Permissions 0.3.10 or later, grant
`media_player.browse_media` and `media_player.play_media` on each Music
Assistant player or group configured on the Music card. **Browse music** opens
the selected output's Music Assistant library. Filter by category, search
saved items, or show favorites only. Selecting an item starts it on that
output. Browsing uses the Music Assistant library exposed to Home Assistant.
The Living Room TV layout follows the existing HA playback automation.

On a Music card with Living Room and Whole house configured, starting
playback on either output pauses active playback on the other first (or uses Stop
if Pause is unsupported or not granted). Already-paused or idle outputs are left
alone. Home Control checks the other output's state before starting playback and
does not stop already-playing members of the selected active group when HA reports
group membership. Music Assistant remains responsible for grouping and queue behavior.
Grant state reads and `media_player.media_pause` (or `media_player.media_stop`)
for both outputs in Home Control Permissions. Choosing an output without playing
leaves both queues alone. Update to Home Control Permissions 0.3.12 for group
metadata and detailed HA-side service error logs. Music commands have a 20-second
request deadline; timed-out commands are not automatically retried.

### Exclusive Music Assistant playback (optional)

Update Home Control Permissions to 0.3.13 or later. In HA's integration
Configure menu, enable **Exclusive Music Assistant playback** once. Home
Control will then use a serialized broker handoff for resume, favorites and
library playback. It discovers all enabled MA players in Home Assistant,
including new speakers, and stops competing active or paused sessions before
starting the selected destination. No separate list of players is needed.
The selected destination still needs its usual state/action permissions and
must be configured on the dashboard to be selectable. Offline or idle players
are skipped (except a recently started destination whose state may still lag), non-MA devices are not targeted, and competing Home Control Play
requests are serialized. The 60-second client deadline covers the multi-player
handoff; a failed or uncertain handoff is not automatically retried. With the
option disabled or an older broker installed, the original pair behavior
remains available.
