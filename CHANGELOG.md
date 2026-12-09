# Changelog

Notable changes to `@chittr/cli`. Versions follow [Semantic Versioning](https://semver.org); before 1.0, a minor version can change behavior.

## [0.5.0] - 2026-12-09

### Added

- `conversation.startup_check` sets how often Antigravity's startup safety check runs. `once`, the default, runs it the first time an `agy` build connects with this version of Chittr and then relies on the recorded pass, so Gemini connects in seconds until `agy` or Chittr changes. `always` runs it on every connection, as before. `never` skips it at your own risk, with a room notice naming the config file. A project config can set it, and `conversation.prevent_project_startup_check: true` in `~/.agents/chittr.yaml` stops projects from changing it. `chittr doctor` always runs the check, and `/config` shows both settings. ([#32])

### Changed

- `chittr update` now checks for running Chittr rooms before installing. When it finds any, it lists their workspaces, warns that they may fail or behave unexpectedly until you quit and relaunch them, and asks `Update anyway? [y/N]`; only `y` or `yes` installs. With no room running it installs without asking, as before. It finds rooms in the default storage location only, not rooms launched with `--state-dir`. The backup reminder it printed just before installing is gone; the [upgrade guide](docs/installation.md#upgrade-and-roll-back) still asks for a backup first. ([#31])
- Antigravity resumes its own Gemini conversation on `/reconnect`, `chittr resume` and recovery, instead of rebuilding its context from the room transcript with a summary turn and a catch-up turn. Chittr keeps a copy of the conversation in the chat's folder and starts `agy` with `--conversation`. If the copy is missing or `agy` can't load it, Chittr rebuilds context as before. Live, a reconnect kept the conversation and took 2.9 seconds once the startup safety check had passed, or about 16 seconds when the check ran; the rebuild took about 5 minutes on `gemini-4-carbon` at high effort. ([#33])
- Grok resumes its own session the same way, with ACP `session/resume`. Live, `/reconnect` took 1.4 seconds instead of 25.7 seconds, which included a summary turn and a catch-up turn. ([#35])
- Antigravity connects about 2 seconds sooner. Chittr checks the `agy` login and model while `agy` starts, instead of before it, and still reports a failed check first. ([#34])

## [0.4.2] - 2026-12-08

### Fixed

- Antigravity turns now follow `conversation.turn_timeout_minutes`. Chittr started `agy` with its own 10-minute limit, so a longer Gemini turn stopped at 10 minutes whatever the setting said. It then failed with a validation error naming `outcomes` and `maintenance`, because `agy` reports a timed-out turn as successful and returns the previous turn's output. Chittr now gives `agy` no limit of its own, and a turn `agy` stops at a time limit fails with a retry notice. ([#30])

## [0.4.1] - 2026-12-08

### Added

- `conversation.startup_check_timeout_seconds` sets how long Antigravity's startup safety check may take, in whole seconds from 1 to 3600. It merges like `turn_timeout_minutes`, applies when a participant connects, and `chittr doctor` uses it too. `/config` shows the effective value. ([#29])

### Fixed

- Antigravity's startup safety check now waits 120 seconds by default instead of 60. Higher-effort models think for a minute or more before the check's tool call, so they failed to connect with "policy enforcement probe timed out". The timeout message now names the limit and the setting. ([#29])

## [0.4.0] - 2026-12-08

### Added

- Antigravity (Gemini) is a supported provider. Setup offers it when `agy` is installed, and `chittr doctor` checks it. `effort` accepts `xhigh` and `max`, and `model` accepts a family such as `gemini-4-hydrogen` alongside `effort`; [Antigravity models](docs/configuration.md#antigravity-models) explains how the two combine. Antigravity still can't receive images: an image sent to it fails with the reason, and text chat with it continues. ([#26])
- `conversation.turn_timeout_minutes` sets how long an agent turn may run before Chittr interrupts it and keeps its messages for retry. A project config overrides the user config, and the default stays 10 minutes. Idle `/reload` applies a change to the next turn without restarting agents, and `/config` shows the effective value. Context maintenance, such as the catch-up after `/reconnect` or compaction, keeps its built-in limits. ([#25])

### Fixed

- Antigravity connects with `agy` 1.5. Its startup safety check now asks for a native `list_resources` call and reads the hook denial from the CLI's tool step, because 1.5 offers the Chittr profile no native write tool and reports hook denials there. The response schema passed to `agy` uses `\xHH` escapes, which its validator accepts, and a turn no longer fails when Gemini tries the denied `manage_task` tool. ([#26])

## [0.3.0] - 2026-10-06

### Added

- Room instructions. Set top-level `instructions.sources` in a user or project config to give every agent in the room the same guidance. Agent-specific instructions still apply alongside them. A project config's `instructions` block replaces the user one, and `instructions: {}` clears it. Each instruction file can be up to 1 MiB, and `/config` shows which config file supplied the room instructions. ([#10])
- `chittr --instructions-file PATH` gives a new conversation a brief that every agent receives. Chittr reads the file once, before first-run setup, and stops the launch if it is missing, unreadable or over 1 MiB. The text is saved with the conversation before any agent starts, so resuming restores it even after the file changes or is deleted. Idle `/reload` keeps the brief, `/new` starts without one and `/config` shows where it came from. The flag works with `--new` and `--web` and is rejected with `resume`, `--session` and `doctor`. The prompt tells agents that the brief takes precedence over room instructions, and room instructions over agent instructions. ([#10])
- The browser sidebar has a **System / Light / Dark** theme picker. **System** follows the operating system setting and is the default. A Light or Dark choice applies before the page first draws and is remembered across launches in a `chittr-theme` cookie, because each launch uses a new port and per-port browser storage would forget it. ([#11])
- `chittr update` updates a verified npm-global installation to npm's latest release, with version and Node compatibility checks, streamed npm output and a backup reminder. ([#12])

### Changed

- First-time setup picks default agents from a checklist instead of a comma-separated list. It offers the supported CLIs it detects (Codex, Claude and Grok), all checked; ↑/↓ moves, Space toggles and Enter confirms. Esc cancels setup without writing a config. Setup no longer offers Antigravity, which is outside this preview's support scope. ([#19])

## [0.2.0] - 2026-10-02

### Added

- The terminal renders Markdown in messages and streaming previews: headings, emphasis, nested lists, quotes, code, links, image references and GFM tables. Narrow tables wrap their cells or switch to labelled fields, and unfinished syntax stays readable while a reply streams. Copying a selection copies the rendered text. The composer and saved messages keep the raw Markdown. ([#7])
- `/attach --status` in the terminal prints why each recipient can or can't receive the staged images, without sending anything or changing the draft. ([#3])
- The package now includes this changelog and two new guides, [Configure Chittr](docs/configuration.md) and [Use Chittr](docs/usage.md), which hold the reference material that used to be in the README. ([#5])

### Changed

- Images work in a default room. Codex, Claude and Grok can receive them with every permission off, including in the first message to Claude and on a resumed Codex thread. Room permissions, skills and command mode no longer affect image delivery. Grok 1.0.13 keeps its earlier restriction, and Antigravity still can't receive images. ([#3])
- Image limits are now 3 MiB per image, and 20 images and 6 MiB per message. Each rejection names the limit it hit. The browser scales an image to at most 2000 px on its long edge, smaller if needed to fit 3 MiB, and uploads it as a PNG. A PNG already within both limits uploads unchanged. Terminal uploads aren't resized. ([#3])
- Image status moved off the sidebar and agent cards. A staged image shows one line for each recipient that can't receive it, such as `@codex can't receive images`, and the browser keeps the full reason behind **Details**. ([#3])
- Claude no longer loses image access partway through a turn when the turn's model changes. ([#3])
- A single provider event can be up to 64 MiB. Chittr now enforces the limit while reading, so an oversized line ends the connection with `Oversized provider event` before the whole line is buffered. The previous 8 MiB check ran only after buffering. ([#3])
- The README is a shorter front page that links to the guides. The configuration guide explains permissions and trusted commands as three command modes: `off`, `sandboxed` and `trusted`. ([#5], [#6])

## [0.1.0] - 2026-09-29

First public preview.

[0.5.0]: https://github.com/chittr/chittr/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/chittr/chittr/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/chittr/chittr/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/chittr/chittr/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/chittr/chittr/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/chittr/chittr/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/chittr/chittr/tree/v0.1.0
[#3]: https://github.com/chittr/chittr/pull/3
[#5]: https://github.com/chittr/chittr/pull/5
[#6]: https://github.com/chittr/chittr/pull/6
[#7]: https://github.com/chittr/chittr/pull/7
[#10]: https://github.com/chittr/chittr/pull/10
[#11]: https://github.com/chittr/chittr/pull/11
[#12]: https://github.com/chittr/chittr/pull/12
[#19]: https://github.com/chittr/chittr/pull/19
[#25]: https://github.com/chittr/chittr/pull/25
[#26]: https://github.com/chittr/chittr/pull/26
[#29]: https://github.com/chittr/chittr/pull/29
[#30]: https://github.com/chittr/chittr/pull/30
[#31]: https://github.com/chittr/chittr/pull/31
[#32]: https://github.com/chittr/chittr/pull/32
[#33]: https://github.com/chittr/chittr/pull/33
[#34]: https://github.com/chittr/chittr/pull/34
[#35]: https://github.com/chittr/chittr/pull/35
