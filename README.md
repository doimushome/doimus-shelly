# doimus-shelly

Shelly smart relays, sensors, and lights via the Shelly HTTP API.

## Setup

1. Install plugin: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-shelly", "source": "github", "native": true`
2. Add device IPs in config.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `devices` | string[] | — | Device IPs (one per line) |
| `pollInterval` | int | 10 | Poll interval in seconds |

## Devices

| Model | Type | Capabilities |
|---|---|---|
| Shelly 1 / 1PM | switch | `on` (+ power, voltage for PM) |
| Shelly 2 / 2.5 | switch / blind | `on` (relay) or `position` (roller) |
| Shelly Plug / Plug S | outlet | `on`, `power`, `voltage`, `current` |
| Shelly Bulb / Duo | light | `on`, `brightness`, `color_temp` |
| Shelly HT | sensor | `temperature`, `humidity`, `battery` |
| Shelly Motion / Door/Window | sensor | `motion` / `contact`, `battery` |
| Shelly Dimmer | light | `on`, `brightness` |
| Shelly EM / 3EM | sensor | `power`, `current`, `voltage` |

Protocol reference: [homebridge-shelly-ng](https://github.com/alexryd/homebridge-shelly-ng) by Alex Rydén (GPL-3.0). No code from it is used — see [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](./LICENSE.md).
