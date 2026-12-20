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
2. Copy `.env.example` to `.env`. Set `HA_URL`, `HA_TOKEN`, and your own `HOME_CONTROL_PIN`. Use a Home Assistant account dedicated to the dashboard. Keep both config and credentials on the VM.
3. Set `HOME_CONTROL_ORIGIN` to the exact browser origin, including the port if applicable. Use an internal HTTPS reverse proxy for live use. Bind the backend to loopback if the proxy runs on the same VM. Otherwise, bind it to an internal interface and restrict access to the proxy.
4. Run `node --env-file-if-exists=.env server.mjs` or build the container. For the container, set `HOST=0.0.0.0`, mount the config read-only at `/app/config.json`, and pass the environment separately. Example with a reverse proxy on the same VM:

```sh
docker build -t home-control .
docker run -d --name home-control --restart unless-stopped \
  --env-file .env -e HOST=0.0.0.0 -p 127.0.0.1:8080:8080 \
  --mount type=bind,src="$(pwd)/config.json",dst=/app/config.json,readonly home-control
```

The landing controls are accessible to anyone who can reach the service. Place it on the trusted LAN or behind your internal access policy. The secondary controls page uses a room-scoped, five-minute browser session. The Lock controls button revokes it immediately. Garage, door lock and script actions require confirmation. PIN attempts are throttled across the server. Run a single instance because sessions and rate limits are kept in memory.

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
