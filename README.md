# Orca Status

A GNOME Shell top-bar indicator for [Orca](https://github.com/stablyai/orca), Stably AI's agentic coding IDE. It is not related to GNOME's Orca screen reader.

- **Pills** count your agents by state: coral for agents that need you (blocked or waiting, gently pulsing), teal for done, and blue for working. Done agents dim after 30 minutes and drop off after 12 hours.
- **The dropdown** lists agents by urgency. Click one to jump to its terminal in Orca.
- **Tokens today** shows today's total from [ccusage](https://github.com/ryoppippi/ccusage), including cache tokens. It refreshes when the menu opens, every 15 s while it stays open, or when you click the row.

## Preview

Top bar with two agents that need you, one done and three working:

<img src="screenshots/pills.png" width="234" alt="Top bar pills: 2 need you, 1 done, 3 working">

The dropdown. The dimmed row is a done agent older than 30 minutes, and the green chip shows tokens used since you last opened the menu:

<img src="screenshots/menu.png" width="437" alt="Dropdown listing agents by urgency, with today's token total">

While Orca isn't running:

<img src="screenshots/offline.png" width="234" alt="Hollow grey dot while Orca isn't running">

The agents and token counts in these screenshots are made up.

## Requirements

- GNOME Shell 51.
- Orca for Linux, installed with the desktop ID `stably-orca.desktop` (as the AUR `stably-orca-bin` package does). The extension only talks to Orca on the local machine.
- Optional: `ccusage` on GNOME Shell's `PATH` (for example `/usr/bin/ccusage`) for the token row. A copy installed only in your shell's `PATH` won't be found.

## Install

```sh
git clone <this repo> ~/src/orca-status-gnome
ln -s ~/src/orca-status-gnome ~/.local/share/gnome-shell/extensions/orca-status@andrei.local
```

Log out and back in (GNOME on Wayland only loads new extensions at login), then run:

```sh
gnome-extensions enable orca-status@andrei.local
```

Code changes also need a re-login. GNOME Shell can't reload an extension in a running session, so use `dev.sh` (below) while iterating.

## How it works

- **Agent state.** The extension reads `~/.config/orca/orca-runtime.json` and asks Orca's local runtime socket for `agent.list` every 2 s (every 10 s while Orca isn't running). It sends the auth token only to a socket inside a private directory. The socket protocol is internal to Orca and can change between releases. If it does, the extension falls back to Orca's CLI (`~/.config/orca/linux-orca-cli-shim/orca agent list --json`).
- **Tokens today.** The extension runs `ccusage daily --json --offline` for today only while the menu is open, with ccusage telemetry turned off (`CCUSAGE_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1`). The extension itself makes no network connections.

## Development

```sh
test/run.sh            # unit tests (gjs), run against temporary config dirs
./dev.sh               # nested GNOME Shell running this checkout (needs mutter-devkit)
./dev.sh eval '<js>'   # run JS inside it
./dev.sh shot out.png  # screenshot it
./dev.sh stop
```

The nested shell gets its own in-memory settings and data directories, so it doesn't touch your real session's state.

## License

MIT
