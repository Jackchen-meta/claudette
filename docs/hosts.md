# Hosts

English · [简体中文](zh-CN/hosts.md)

A host is a program that launches `claude` for you, such as T3 Code or an editor. claudette takes
`claude`'s arguments, so a host can launch it in `claude`'s place. A host finds it one of two ways:

- Through the `claude` link from [installation](configuration.md#install), when the host looks
  `claude` up on `PATH` and the link's folder is on the host's `PATH`. A desktop app started from
  the Dock or Finder may not get your shell's `PATH`. If its Claude provider finds no `claude`, or
  reports a version other than the remote machine's, use the binary setting instead.
- Through the host's own binary setting, set to claudette's absolute path. That works whatever the
  host's `PATH` holds.

Run the host on the local machine, where it can use your ssh agent. claudette also needs the remote
machine: set `host` in its [settings](configuration.md#configure), or `CLAUDETTE_HOST` in the host's
environment. A host's phone app connects to that process on the local machine, so the local machine
has to stay awake while you use it.

## T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) drives Claude through its built-in Claude provider,
and with claudette behind it T3 works as usual: approvals, diffs, checkpoints, worktrees and thread
history all refer to files on your local machine, while Claude runs on the remote machine.

The provider runs `claude` by default (**Binary path** `claude`), so the link is enough. To set it
explicitly, put claudette's absolute path in **Binary path** under **Settings → Providers → Claude**,
and add `CLAUDETTE_HOST` to the provider's environment variables if T3's environment lacks it. In
`~/.t3/userdata/settings.json` that is:

```json
{ "providerInstances": { "claudeAgent": { "driver": "claudeAgent", "enabled": true, "config": { "binaryPath": "/Users/me/.local/bin/claudette" } } } }
```

Start with the desktop app, or `t3 serve` in a terminal, before moving to the background service.

T3 also runs `claude -p` to write thread titles, commit messages and pull request descriptions. Those
runs go through claudette as well, and when T3 lets the model read the repository, it reads your
local checkout under the tool list and `git` rules T3 sets.

## Paseo

[Paseo](https://paseo.sh) also drives Claude through a Claude provider. With the link in place, its
built-in provider runs claudette when it runs `claude`. A separate provider whose `command` is
claudette has its own name and remote machine. Merge this into `~/.paseo/config.json` and run
`paseo reload`:

```json
{
  "agents": {
    "providers": {
      "claude-mini": {
        "extends": "claude",
        "label": "Claude on mini",
        "command": ["/Users/me/.local/bin/claudette"],
        "env": { "CLAUDETTE_HOST": "mini" }
      }
    }
  }
}
```

"Claude on mini" then shows up as a provider with Claude's usual modes (plan, default,
acceptEdits, auto, bypassPermissions).

## magpie

[magpie](https://usemagpie.ai) lends a Claude subscription to the other agents on the machine, such
as Codex, OpenCode and Gemini CLI, by driving the local `claude` binary. magpie uses the `claude` it
finds on `PATH`, so with the link it drives claudette, and the subscription signed in on the remote
machine serves every agent on the local machine. `magpie accounts add claude` runs `claude auth`,
which claudette passes to the remote machine.

What to expect:

- Replies arrive one message at a time instead of streaming: magpie's streaming needs a script
  loaded into a Claude Code on the local machine.
- Only the remote machine's login is used. Saved accounts with their own `CLAUDE_CONFIG_DIR` don't
  carry over, so magpie's failover between Claude accounts has one account to use.

## ACP clients

Zed, JetBrains AI Assistant, [Toad](https://github.com/batrachianai/toad),
[acpc](https://github.com/AkaraChen/acpc), acpx and other clients of the
[Agent Client Protocol](https://agentclientprotocol.com) run Claude through the
[claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) adapter, which drives
Claude Code through the Agent SDK. The adapter runs the binary named in `CLAUDE_CODE_EXECUTABLE`
when that is set, so pointing it at claudette moves Claude to the remote machine while its tools act
on the local machine's files. In Zed, add a custom agent to `~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "Claude on mini": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "@agentclientprotocol/claude-agent-acp"],
      "env": { "CLAUDE_CODE_EXECUTABLE": "/Users/me/.local/bin/claudette", "CLAUDETTE_HOST": "mini" }
    }
  }
}
```

In acpc, add an agent to `~/.config/acpc/config.toml`:

```toml
[[agents]]
slug = "claude-mini"
name = "Claude on mini"
command = "npx"
args = ["-y", "@agentclientprotocol/claude-agent-acp"]
env = { CLAUDE_CODE_EXECUTABLE = "/Users/me/.local/bin/claudette", CLAUDETTE_HOST = "mini" }
```

The adapter's standalone executable, from its releases, can be the `command` instead and needs no
Node.js. Other clients take the same command and environment in their agent settings.

Edits land in the editor's checkout and its diffs show local paths. The editor's MCP servers run on
the local machine. Its thread history shows the same sessions as `claude --resume`.

## Other Agent SDK hosts

Any program built on the Claude Agent SDK can use claudette by setting the executable:

```ts
query({ prompt, options: { pathToClaudeCodeExecutable: "/Users/me/.local/bin/claudette", cwd } });
```

## Other hosts

Each of these has a setting for the `claude` it runs:

| Host | Setting |
|---|---|
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | Set the Claude Code executor's `base_command_override` to claudette. |
| [Claude Code UI](https://github.com/siteboon/claudecodeui) | Set `CLAUDE_CLI_PATH` to claudette. |
