# opencode-copilot-quota

An [opencode](https://opencode.ai) TUI plugin that shows your **GitHub Copilot premium quota** in the session sidebar, so you know whether you will make it to the end of the month.

Works with **opencode 1.x** and **opencode 2.x**.

```
Copilot (business)
██████████████████░░░░░░
22 679 / 30 000 remaining (76%)
Reset Nov 1 · 19 d
Budget/day 1 237 · usage/day 578
Today 120 / 1 250
End-of-month projection 17 917
```

- **Progress bar**: green when on track, yellow when you consume faster than the calendar, red below 10%
- **Remaining / total credits** and percentage
- **Reset date** and days left in the billing period
- **Daily budget** (what you can spend per day until the reset) vs. your **actual daily usage**
- **Credits consumed today** vs. today's budget (see [Today's usage](#todays-usage))
- **Projection** at the end of the period, or a warning `Runs out in ~N d at current pace`
- Overage count when relevant
- **Compact one-line summary in the bottom status line** when the sidebar is hidden
- English and French UI

> Copilot does not expose a raw token balance. Plans with token-based billing are measured in **premium credits** (computed from tokens consumed and model multipliers), which is what this plugin displays.

## Requirements

- opencode **≥ 1.17** (1.x TUI plugins) or **2.x**
- The `github-copilot` provider connected in opencode (`/connect` → GitHub Copilot)
- `git`

## Installation

The plugin is not published on npm. Clone the repository anywhere, for example:

```sh
git clone https://github.com/remyb-dev/opencode-copilot-quota.git ~/.local/share/opencode-copilot-quota
```

No `npm install` or build step is needed: opencode compiles the TypeScript/JSX source itself. Then reference the clone in the opencode config of your version, using an **absolute path** (`~` is not expanded).

### opencode 2.x

In `~/.config/opencode/cli.json`, reference the **directory**:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    {
      "package": "/Users/me/.local/share/opencode-copilot-quota",
      "options": { "language": "fr" }
    }
  ]
}
```

Valid edits of `cli.json` are reloaded while the TUI is running.

### opencode 1.x

In `~/.config/opencode/tui.json` (global) or `.opencode/tui.json` (project), reference the **`src/tui.tsx` file**. This is a separate file from `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": [["/Users/me/.local/share/opencode-copilot-quota/src/tui.tsx", { "language": "fr" }]]
}
```

Without options: `"plugin": ["/Users/me/.local/share/opencode-copilot-quota/src/tui.tsx"]`. Restart opencode afterwards.

The block appears in the right sidebar of any session (it is shown when the terminal is wide enough; on 1.x it can be toggled with the `session.sidebar.toggle` keybind).

### Update

```sh
git -C ~/.local/share/opencode-copilot-quota pull
```

Then restart opencode (1.x), or wait for the automatic reload (2.x).

## Options

| Option           | Default     | Description                                                                      |
| ---------------- | ----------- | -------------------------------------------------------------------------------- |
| `language`       | auto (`en`) | `"en"` or `"fr"`. Auto-detected from `LC_ALL` / `LC_MESSAGES` / `LANG` / `Intl`. |
| `refreshMinutes` | `5`         | Periodic refresh interval.                                                       |
| `minGapSeconds`  | `30`        | Minimum delay between two refreshes triggered by session activity.               |
| `order`          | `50`        | Position in the sidebar, lower = higher (opencode 1.x only).                     |
| `workDays`       | every day   | Worked days of the week, `1` = Monday … `7` = Sunday. See below.                 |
| `bottomBar`      | `true`      | Compact summary in the status line when the sidebar is hidden.                   |
| `enterpriseUrl`  | auto        | GitHub Enterprise host, e.g. `"cagip.ghe.com"`. See below.                       |

### GitHub Enterprise

When opencode is connected to GitHub Copilot through a GitHub Enterprise host (`/connect` → GitHub Copilot → Enterprise), the host it stores with the credentials (`enterpriseUrl`) is used automatically, and the quota is read from `https://api.<host>/copilot_internal/user` (e.g. `https://api.cagip.ghe.com`). To force it, set the `enterpriseUrl` option or the `COPILOT_QUOTA_ENTERPRISE_URL` environment variable (which takes precedence); a bare host or a URL is accepted:

```json
{ "enterpriseUrl": "https://cagip.ghe.com" }
```

A `401` error usually means the token was sent to the wrong host (e.g. an enterprise token to `api.github.com`).

### Worked days

By default every calendar day counts. If you only use Copilot on some days of the week, list them in `workDays` to refine the prediction. Days are ISO weekday numbers: `1` = Monday, `2` = Tuesday, … `7` = Sunday (`0` is also accepted for Sunday).

```json
{ "workDays": [1, 2, 3, 4, 5] }
```

| Example           | Meaning                         |
| ----------------- | ------------------------------- |
| `[1, 2, 3, 4, 5]` | Monday to Friday                |
| `[1, 2, 3, 4]`    | Monday to Thursday (4-day week) |
| `[1, 2, 4, 5]`    | Every weekday but Wednesday     |
| `[0, 1, 2, 3, 4]` | Sunday to Thursday              |

The daily usage, the daily budget, the projection and the bar color are then computed over **worked days only** (weekdays are evaluated in local time). The labels become `Budget/workday` / `usage/workday`, and the reset line also shows the worked days left:

```
Reset Nov 1 · 19 d (13 wd)
Budget/workday 1 745 · usage/workday 810
```

The `Runs out in ~N d` warning remains expressed in calendar days. Invalid values are ignored; an empty or invalid list means every day.

### Today's usage

The API only returns the credits used since the start of the billing period, so the plugin remembers the counter locally, per GitHub host, in `~/.local/state/opencode/copilot-quota.json` (`$XDG_STATE_HOME` is honored). Today's usage is the current counter minus its value at the start of the day, i.e. the last value observed before today.

It is shown as `Today 120 / 1 250`: credits consumed since local midnight / today's budget (remaining credits at midnight spread over the worked days left, so it does not shrink as you consume). The figure turns yellow above the budget. On a non-worked day (with `workDays`) only the usage is shown.

Limits:

- the very first time the plugin runs, today's earlier usage is unknown and the counter starts at 0;
- usage made elsewhere (VS Code, github.com…) between the last observation of a previous day and midnight is counted as today's.

### Bottom bar

When the session sidebar is hidden (narrow terminal, or toggled off with `session.sidebar.toggle`), a one-line summary is shown in the status line at the very bottom, just left of the session context details:

```
~/dev/my-project     Copilot 20% · 6 000 · today 120 · budget 750 · usage 1 852 /d · ⚠ ~5 d  │  45.2K (23%)  ctrl+p commands
```

Remaining percentage (colored like the progress bar), remaining credits, credits consumed today (yellow above today's budget), daily budget and daily usage (`/wd` with `workDays`; usage turns yellow when above the budget), and the run-out delay when the projection exceeds the quota, followed by a separator. When space is short, the remaining credits, then today's usage, then the budget and usage, are dropped (`Copilot 20% · ⚠ ~5 d  │`); opencode's own details are never truncated, the directory is. It disappears as soon as the sidebar is shown again, stays visible while a response is being generated, and is hidden while opencode shows a retry message on that line (or, during generation, when even the shortest variant does not fit next to the spinner).

Set `"bottomBar": false` to disable it. How it is inserted depends on the opencode version:

- **opencode 2.x**: through the public `prompt.footer.file` slot (placed right after it, i.e. just before opencode's details). The available width is measured from the footer row and re-checked every second, since opencode's own items can change size without notifying plugins.
- **opencode 1.x**: that status line has no plugin slot. The plugin re-renders the session prompt through the `session_prompt` slot, with the same properties as opencode, and puts the summary in the prompt `hint` (the left part of the line, normally the directory). Consequences: another plugin replacing `session_prompt` would conflict with it, and the directory shown is the project directory. While a response is being generated, opencode replaces the hint with its spinner, so the summary is overlaid on the same line instead, at a position measured from the prompt's layout (refreshed every 250 ms during generation). With `"bottomBar": false`, the stock prompt is kept.

## When is the data refreshed?

1. When opencode starts
2. Every `refreshMinutes`
3. After each assistant response (`session.idle` on 1.x, `session.execution.succeeded` / `failed` on 2.x), at most once every `minGapSeconds`

GitHub itself may take a little while to account for the latest requests, so the figure can lag by one or two responses. On network errors the last known value is kept.

## How it works

The plugin reuses the Copilot OAuth token that opencode already stores locally:

| opencode | Location                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| 1.x      | `~/.local/share/opencode/auth.json`                                            |
| 2.x      | `credential` table of `~/.local/share/opencode/opencode.db` (opened read-only) |

`$XDG_DATA_HOME` and `$OPENCODE_DB` are honored. Both locations are tried, and the `COPILOT_QUOTA_TOKEN` environment variable overrides them. With opencode 2.x connected to a **remote** server, the credentials are not on your machine: set `COPILOT_QUOTA_TOKEN`.

It then calls:

```
GET https://api.github.com/copilot_internal/user
```

(or `https://api.<host>/copilot_internal/user` for GitHub Enterprise)

and uses `quota_snapshots.premium_interactions` (`entitlement`, `remaining`, `credits_used`, `percent_remaining`, `overage_count`) and `quota_reset_date_utc`. The token is never sent anywhere else.

The daily usage is `credits used / days elapsed since the period start`, and the projection extrapolates that rate to the reset date. With `workDays` set, only worked days are counted in both.

> ⚠️ `copilot_internal/user` is an **undocumented** GitHub endpoint (the one used by the official editor extensions). It may change without notice.

## Development

```sh
npm install
npm run typecheck
npm run build      # optional: compiles src/tui.tsx -> dist/tui.js
```

A single module serves both plugin APIs. Its default export is `{ id, tui, setup }`:

- opencode 1.x calls `tui(api, options)` (`@opencode-ai/plugin/tui`)
- opencode 2.x calls `setup(context)` (`@opencode/plugin/tui`)

Each loader ignores the other key. Both adapters feed the same host-independent core (`start()` in [`src/tui.tsx`](src/tui.tsx)).

Entry points:

| File           | Used by                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| `src/tui.tsx`  | opencode 1.x when referenced as a file; `./tui` export in `package.json` (resolved first by opencode ≥ 2.2) |
| `tui.ts`       | opencode 2.x < 2.2 when the directory is referenced (re-exports `src/tui.tsx`)                 |

The `./tui` export must point to a file present in the git clone: since opencode 2.2, a missing target makes the plugin silently ignored. `dist/` is not committed, so the export targets the source.

`npm run build` (optional, output not used by the git-clone install) precompiles the JSX with Babel + `babel-preset-solid` (`universal` mode, targeting `@opentui/solid`), because opencode 1.x does not transform JSX inside `node_modules`. At runtime, opencode resolves `@opentui/solid` and `solid-js` to its own copies, so the plugin has no runtime dependencies.

## License

MIT
