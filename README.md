# Quota for magpie — Stream Deck plugin

A Stream Deck plugin that shows what is left of your AI subscriptions, coding plans and key balances, as read by [magpie](https://usemagpie.ai), on a key or on a Stream Deck + dial.

The look follows Elgato's own Codex plugin: a caption, the share left in large type, the window and when it resets, and a meter.

## How it works

magpie gathers every account's usage (each provider plugin's `auth.usage` hook, its built-in vendors, key balances) and serves it on its local gateway at `GET /v1/magpie/quotas`. The plugin reads the kept readings (`?kept=1`), which never reach the vendors, every 60 seconds by default. Holding a key or pushing a dial asks magpie to read the account from the vendor again.

## Requirements

- Stream Deck 7.1 or later, on Windows 10+ or macOS 13+
- magpie running on this computer (or another one sharing its gateway on the network)

## Install

Download `dev.s2m.magpie-quota-sd.streamDeckPlugin` from the [latest release](https://github.com/gcnwm/magpie-quota-sd/releases/latest) and open it: Stream Deck asks to install the plugin.

Or build and link it from source:

```sh
pnpm install
pnpm build
pnpm sd:link      # links the .sdPlugin folder into Stream Deck
```

`pnpm sd:pack` builds the installer into `dist/`.

## Use

Drag **Quota for magpie → Usage** onto a key or a dial, then choose in its settings:

| Setting | |
|---|---|
| Account | Which account, coding plan or key to show. Empty: the first one with a reading. |
| Window | Tightest first (auto), **5 hours**, **7 days / weekly**, Balance, or one of the account's own windows. 5 hours and 7 days pick that window on any account that has one, whatever the vendor names it. |
| Show | The share left, or the share used. |
| Every (s) | How often to read magpie, 15 seconds or more (default 60). |
| Gateway | magpie's address, `http://127.0.0.1:3425` by default (`https://` required for remote hosts). Shared by every key. |
| Gateway key | Only for a magpie on another computer (requires `https://`): one of its gateway keys. |

| | Key | Dial |
|---|---|---|
| Next window | Tap | Turn, or tap the strip |
| Read again from the vendor | Hold | Push, or hold the strip |

The meter turns red at 10% left or less. A dimmed key means the reading shown is an old one, since the latest read failed. When reading again fails, the key or dial shows an alert, and the reason is in the plugin's log.

## Privacy

The plugin talks only to the magpie gateway you set, and collects no data. A gateway key, if you set one, is kept in Stream Deck's settings on this computer.

## Develop

```sh
pnpm watch         # rebuild on change and restart the plugin
pnpm typecheck
pnpm sd:validate
```

To release, bump `Version` in the manifest and `version` in `package.json`, then push a tag such as `v0.1.1`: CI builds the installer and publishes it on the release, with the tag's message as its notes.

- `src/quota.ts` reads the gateway and picks windows.
- `src/render.ts` draws the key (144×144) and dial (200×100) images as SVG.
- `src/actions/usage.ts` is the action: keys, dials, settings and the property inspector's lists.
- The plugin's log is `%APPDATA%\Elgato\StreamDeck\logs\dev.s2m.magpie-quota-sd0.log` (on macOS, `~/Library/Logs/ElgatoStreamDeck/`).

## License

[MIT](LICENSE) © Zois Li
