# magpie-joyclaw: JD JoyClaw model plugin for magpie

[中文](README.md) | English

Connect the daily free points of the JD JoyClaw desktop app to magpie. Pure Node.js, zero dependencies: sign in once and use DeepSeek V4, Kimi K2.5, JoyAI 1.3T and other official models directly — no API key to apply for.

## ⭐ Highlights

- **Free quota**: sign in and use the points JD grants every day, deducted by each model's rate
- **No API key**: no console, no key application — sign in once with your JD account and keep using it
- **Full model lineup**: DeepSeek V4 Pro, DeepSeek V4 Flash, Kimi K2.5 and JoyAI 1.3T, synced with the official catalog in real time
- **Daily check-in**: one command to claim the daily points, and the before/after balance is reported honestly — never a fake success

## 🚀 Quick start

### 1. Clone the repository

```bash
# Gitee mirror (fast from mainland China)
git clone https://gitee.com/yhl5244/magpie-joyclaw.git

# GitHub original
git clone https://github.com/5244DragonLin/magpie-joyclaw.git

cd magpie-joyclaw
```

### 2. Add the plugin to magpie

Run this from the parent directory of the clone, pointing at the cloned folder:

```bash
magpie plugin add ./magpie-joyclaw
```

magpie loads this folder **in place** — nothing is installed, built or copied. The plugin has zero dependencies, so `bun install` is not needed either. After editing the source, let magpie reload its config to take effect.

### 3. Sign in with your JD account

```bash
magpie plugin login joyclaw
```

Two sign-in methods: choose **Browser sign-in** to open JD's official login page and sign in with an SMS code; or, on a machine where the JoyClaw desktop app is installed and signed in, paste the login ticket the desktop app saved locally.

**What you sign in to**: your JD account (the JoyClaw account), not a separately issued API key. The plugin exchanges the JD account ticket `ptKey` for a per-account, stable model access key.

**How to sign in** (pick one):

- **Browser sign-in**: opens JD's official login page (`joyclaw.jdcloud.com/login`, the same callback flow the JoyClaw desktop app uses). After signing in with an SMS code or QR scan, it returns to magpie automatically — the desktop app does not need to be installed.
- **Paste `ptKey`**: if the JoyClaw desktop app is installed and signed in on this machine, paste the ticket it stored — on Windows `%APPDATA%/JoyClaw/state/team-user.json`, on macOS `~/Library/Application Support/JoyClaw/state/team-user.json` — take its `ptKey` field (any JD login state works too).

**Where sign-in information is stored**: magpie stores it in `plugin-auth.json` under its config directory (`~/.config/magpie/` or `$XDG_CONFIG_HOME/magpie/`, mode 600, same format as OpenCode's `auth.json`): the first account lives under `joyclaw`, additional accounts under `joyclaw#xxxxxx`, with `{ type: "api", key: <ptKey>, userId }`. The plugin itself writes no login files; the exchanged JoyClaw API key is cached in memory per account only (30 minutes by default, adjustable with the `keyTtlMinutes` plugin option). Sign out with `magpie plugin logout joyclaw`.

### 4. Start using it

```bash
magpie plugin                  # accounts, models and load errors
magpie provider test joyclaw   # send one tiny request to verify connectivity
```

Then pick a joyclaw model inside magpie and chat.

Agent2API users: install it from the plugin page in the admin panel, pointing at this directory.

## 🧠 Models

After sign-in the plugin syncs the models available to each account from JoyClaw's official catalog (`modelPage`), along with live rates, context/output limits and whether image input / tool calls are supported. If the catalog cannot be fetched, the built-in fallback catalog is used:

| Model ID | Name | Context / output | Rate per call |
|---|---|---|---|
| `DeepSeek-V4-pro` | DeepSeek V4 Pro | 1,000,000 / 64,000 | 3 |
| `DeepSeek-V4-Flash` | DeepSeek V4 Flash | 1,000,000 / 64,000 | 0.25 |
| `Kimi-K2.5` | Kimi K2.5 | 256,000 / 64,000 | 1 |
| `JoyAI-1.3T` | JoyAI 1.3T | 320,000 / 64,000 | 0 (free, no points) |

Use a model as `joyclaw/<model ID>` (e.g. `joyclaw/DeepSeek-V4-Flash`). The actual models, context lengths and capabilities come from the official catalog synced for that account; the free-model list (`JoyAI-1.3T`) takes precedence over the upstream rate API's responses.

## 💳 Quota display

The quota card reports daily free points against a **10,000-point daily plan allowance**: it shows the plan name (JoyClaw 免费积分), the used percentage and `used / 10,000 points`; when the balance hits zero or goes into arrears the progress bar fills up (used ≥ 100%). The balance itself is still shown as `N points remaining`. Free models (JoyAI-1.3T etc.) do not consume points and are not blocked by the quota check.

## 📁 Project layout

```text
magpie-joyclaw/
├── index.mjs            # plugin implementation (provider / login / request forwarding / usage / check-in)
├── opencode.mjs         # loader entry for the magpie host
├── tests/
│   └── joyclaw.test.mjs # unit tests
├── assets/              # README images
│   ├── joyclaw-icon-alpha.png # plugin icon: official artwork, background removed + cropped (inlined in package.json)
│   ├── joyclaw-icon.svg # alternate flat vector (monochrome silhouette, sharper at small sizes)
│   ├── donate_alipay.jpg
│   └── donate_wechat.jpg
├── package.json
├── LICENSE
├── README.md            # Chinese README (default)
└── README.en.md         # English README
```

`opencode.mjs` is a single forwarding line that hands the plugin to the magpie host; all the real logic lives in `index.mjs`.

## ❓ FAQ

**Q: Do I need to apply for an API key myself?**

A: No. The plugin exchanges your JD account login ticket for model access credentials, fully automatically, and reuses them per account — you only sign in once.

**Q: Where do the points come from, and do they run out?**

A: The JoyClaw desktop app grants points on each daily login; the plugin checks in automatically and shows the balance. Points are deducted by each model's rate — higher-rate models burn faster. When points run low the usage page shows a warning; after they run out they reset at midnight (next day 00:00 local time).

You do not need to sign in again. If you see "account not signed in", look at the balance first: if the balance can still be fetched, the ticket is fine — today's points are simply used up.

**Q: Can I use it without the JoyClaw desktop app?**

A: Yes. Browser sign-in uses JD's official login page with the same callback flow as the desktop app, so it does not depend on the desktop app being installed. Only the "paste ticket" method requires the desktop app to have been installed and signed in on this machine.

**Q: How long until the login expires?**

A: When the ticket becomes invalid (login from another location, cleared login state, etc.) the account is marked expired; just sign in again — the saved configuration does not need to be re-entered.

## 📝 Known issues / To improve

- [ ] The ticket lifetime and auto-renewal mechanism is not understood yet: ideally an expired ticket would recover automatically without a manual re-login

## 🤝 Contributing

Issues and PRs are welcome. The flow:

1. Fork this repository
2. Create a branch (`git checkout -b feat/xxx`)
3. Commit your change (`git commit -m "feat: xxx"`)
4. Open a Pull Request

## 📋 Changelog

### v0.1
- First release: magpie-JoyClaw plugin, direct access to DeepSeek, Kimi and JoyAI models, daily points auto check-in with balance display, and a clear exhausted-quota message when points run out

## ☕ Donate

If this plugin saves you money on models, feel free to buy me a coffee.

| Alipay | WeChat |
|--------|--------|
| ![Alipay](assets/donate_alipay.jpg) | ![WeChat](assets/donate_wechat.jpg) |

## ⚠️ Disclaimer

This plugin connects to JoyClaw through unofficial APIs and is for personal learning and self-use only. Do not resell it commercially or redistribute it at scale. Any consequences of using this plugin are borne by the user; the author assumes no legal responsibility.

## 📃 License

Open source under the [MIT](LICENSE) license.
