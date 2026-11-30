<p align="center"><img src="docs/logo.svg" alt="claudette: Claude's mascot with a small bow, floating above a laptop it is tethered to" width="200"></p>

<h1 align="center">claudette</h1>

<p align="center">
  <a href="https://github.com/oshinop/claudette/actions/workflows/ci.yml"><img src="https://github.com/oshinop/claudette/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/oshinop/claudette/releases/latest"><img src="https://img.shields.io/github/v/release/oshinop/claudette?include_prereleases&sort=semver" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/oshinop/claudette" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="macOS and Linux">
</p>

<p align="center">English · <a href="README_zh-CN.md">简体中文</a></p>

A drop-in `claude` that runs Claude Code on another machine, reached over ssh, and its tools on the
local machine: your files, builds and git stay local, while the remote machine holds the login.

## What you get

- Nothing to change: anything that launches Claude Code launches claudette, and your settings,
  permission rules, hooks, skills, plugins and MCP servers apply as they would locally.
- Little load on the local machine: Claude Code itself runs on the remote machine, so a modest
  machine keeps many agents going at once, with no Claude Code install or login of its own.
- No telemetry from the local machine: claudette sends none, and Claude Code's own comes from the remote
  machine.
- Sessions that survive the local machine sleeping or the network dropping.

## Use cases

- [T3 Code](https://github.com/pingdotgg/t3code) and [Paseo](https://paseo.sh) run many Claude
  threads at once; with claudette, all of them run on a Mac mini at home instead of the local machine
  (setup: [T3 Code](docs/hosts.md#t3-code), [Paseo](docs/hosts.md#paseo)).
- [magpie](https://usemagpie.ai) lends a Claude subscription to Codex, OpenCode and other agents;
  with claudette, the subscription signed in on the remote machine serves the local machine's agents
  ([setup](docs/hosts.md#magpie)).
- Clients that speak [ACP](https://agentclientprotocol.com), such as Zed, JetBrains AI Assistant,
  [Toad](https://github.com/batrachianai/toad) and [acpc](https://github.com/AkaraChen/acpc), run
  Claude through the [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)
  adapter; with claudette behind it, Claude runs on the remote machine and works on the local machine's
  files ([setup](docs/hosts.md#acp-clients)).

## Set up

```sh
curl -fsSL https://raw.githubusercontent.com/oshinop/claudette/main/scripts/install.sh | CLAUDETTE_HOST=mini sh
claudette +doctor                               # checks ssh and the remote machine
ln -s "$(command -v claudette)" ~/bin/claude    # a folder on PATH, ahead of any other claude
```

`claudette +update` installs a newer release; claudette's own commands mention one when it is out.
[Installation and configuration](docs/configuration.md) covers what both machines need, the other
settings and updating.

## Use

Run `claude` as you always do. [Usage](docs/usage.md) covers what's specific to claudette and what
to watch out for, and [hosts](docs/hosts.md) how to point T3 Code, Paseo, an ACP client or an Agent
SDK program at it.

## Development

Building, testing and releasing are described in [testing](docs/testing.md#development).

## Contributing

Issues and pull requests are welcome on [GitHub](https://github.com/oshinop/claudette).

- **Bug reports:** include the output of `claudette +doctor`, both machines' operating systems, and
  the app that launched claudette, if any (T3 Code, Paseo, an ACP client). The `log` setting
  ([configuration](docs/configuration.md#configure)) records every message between claudette and
  claude and every file the remote claude asks for. It contains prompts and file contents, so share
  only the relevant part.
- **Hosts and clients:** a report that a host from [hosts](docs/hosts.md) works or doesn't, with
  its version and what you tried, helps as much as code.
- **Pull requests:** see [development](docs/testing.md#development) for the checks and docs a change
  needs.

## Acknowledgements

The idea of running Claude Code remotely while replacing its file and shell tools with local ones
of the same names and inputs comes from [cc-remote](https://github.com/AkaraChen/cc-remote) by
AkaraChen.

## More

- [Design](docs/design.md): the workspace, settings, MCP servers, the relay
- [Startup latency](docs/latency.md)
- [Testing](docs/testing.md)
- [Limitations](docs/limitations.md)
