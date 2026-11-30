# Usage

English · [简体中文](zh-CN/usage.md)

Once claudette is installed and linked as `claude` ([installation](configuration.md)), you use it as
you use Claude Code. This page covers what's specific to claudette and what to watch out for.

## Running claude

```sh
claude                                  # Claude Code's interface
claude -p "summarize the last commit"   # one-shot, for scripts
claude --continue                       # the project's last session
claude --resume <session-id>            # any session of the project
```

If Claude Code isn't signed in on the remote machine, the first `claude` you run in a terminal shows
its sign-in, and the remote machine keeps that login for every session after it.

claudette keeps sessions where a local claude keeps them, in `~/.claude/projects` on the local
machine. So `--continue` and `--resume` find every session of the project: the ones started from a
terminal, the ones T3 Code or Paseo started, and the ones a local claude wrote before you switched.

Claude Code's own commands, such as `claude auth` or `claude doctor`, run unchanged on the remote
machine. claudette's own commands start with `+`. `claude +doctor` checks ssh and the remote
machine, `claude +update` installs the latest release, and `claude +help` lists these commands. In
a terminal, all of them except `+update` also tell you when a newer release is out. If `+` gets in
your way, choose another `prefix` in the [settings](configuration.md#configure).

To run claudette from T3 Code, Paseo, magpie or an Agent SDK program, see [hosts](hosts.md).

## MCP servers

Set up MCP servers with `claude mcp` on the local machine. It writes the same files a local claude
writes: `~/.claude.json` for user and local scope, and the project's `.mcp.json` for project scope.
These servers run on the local machine, so a server on its `localhost` works too.

```sh
claude mcp add --scope user fs -- npx @modelcontextprotocol/server-filesystem .
claude mcp add --scope project lint -- node tools/lint-mcp.js   # writes .mcp.json
claude mcp list                                                 # every server a session gets
claude mcp remove fs
```

Add `--remote` to run a server on the remote machine instead, for example one that needs to be near
the remote machine's network or files:

```sh
claude mcp add --remote --transport http docs https://example.com/mcp -H 'Authorization: Bearer …'
```

`claude mcp list` and `claude mcp get` check each server the way Claude Code does, and check remote
servers from the remote machine. `claude mcp add-json`, `claude mcp add-from-claude-desktop` (the
local machine's Claude Desktop) and `claude mcp reset-project-choices` work too. `${VAR}` in a
server's settings is filled in from the local machine's environment, for remote servers as well,
and a server's `headersHelper` runs on the local machine.

A project's `.mcp.json` servers start once you approve them. claudette shows no approval prompt:
`claude mcp add --scope project` approves the server it adds, and you approve others with
`"enabledMcpjsonServers"` in `.claude/settings.local.json`.

A server that needs an OAuth sign-in shows `! Needs authentication`. Sign in with
`claude mcp login <name>`: the browser opens on the local machine (or, with `--no-browser`, you paste
the redirect URL), and the tokens stay on the local machine, in `~/.config/claudette/mcp-oauth`.
`--client-id`, `--client-secret` and `--callback-port` on `claude mcp add` work as in Claude Code, and
`claude mcp logout` signs out.

## Plugins

`claude plugin install`, `claude plugin marketplace add` and the other plugin commands work on the
local machine's plugins, as with a local claude. Sessions load what's installed and enabled, and the
plugins' hooks and MCP servers run on the local machine.

## Browsing through the remote machine

claudette opens a browser on the local machine that goes online through the remote machine.
Websites see the remote machine's address, names resolve there, and `localhost` in the window is
the remote machine's own. Use it to reach a dashboard or service only the remote machine can see,
or to browse from where the remote machine is.

```sh
claude +browser                         # a window that goes online through the remote machine
claude +browser https://example.com     # the same, opening a page
```

`+browser` stays in the terminal while you use the window. Quitting the browser ends it, and Ctrl-C
in the terminal closes the window.

Links that programs on the remote machine open come to the same browser, such as Claude Code
signing in to a server you added with `--remote`. `claude +setup` asks which browser to use (the
[`browser`](configuration.md#configure) setting):

- The managed browser, the recommended choice: a separate browser that claudette manages and that
  goes online through the remote machine. Websites see an everyday computer with a fingerprint of
  its own for each remote machine, so they can't easily link the visit to you or tell it apart from
  other visitors at the remote machine's address.
- The installed browser: your default browser, in a profile of its own for each remote machine,
  that also goes online through the remote machine, WebRTC included. Websites see the remote
  machine's address, but the browser is your own, so they may recognize you. It works with browsers
  built on Chromium (Chrome, Brave, Edge and others) or Firefox; with Safari or another browser
  nothing opens.
- Not on the local machine: programs on the remote machine show their links as usual, and
  `+browser` asks you to choose a browser first.

Pages open only over `https`, and `http` only to the remote machine's `localhost`, such as the page
a sign-in returns to.

The managed browser is [Camoufox](https://github.com/daijro/camoufox). `+setup` downloads it (about
160 MB on macOS, 540 MB on Linux) and keeps it in `~/.config/claudette/browser`. A new claudette
version may need a newer one; `+doctor` says so, and `+setup` or `+update` downloads it. Each remote
machine gets its own profile, with no cookies or extensions from your usual browser, and keeps the
same made-up computer. Websites see a language and time zone that match where the remote machine's
connection comes out, and the local machine's operating system.

The window stays connected to the remote machine while `+browser` or any session that opened a link
there is running, and closes when the last of them ends. If a window can't be kept on that
connection, it never gets the page, and you get an error saying why. The browser needs the remote
machine's sshd to allow TCP forwarding, which it does by default.
[viahost](https://github.com/oshinop/viahost) describes how it works.

## The clipboard

`pbcopy` and `pbpaste` on the remote machine use the local machine's clipboard (on Linux, through
wl-clipboard, xclip or xsel).

## Sessions talking to each other

Sessions on the same local machine, whether in terminals or in hosts, can find each other with
ListAgents and message each other with SendMessage. Sessions on other local machines that use the
same remote machine don't see them.

## Things to watch out for

### Prefer a host to Claude Code's interface

Claude Code's interface is drawn on the remote machine and shown through ssh. Every keystroke and
redraw crosses the network, each start takes a few round trips longer than a local one
([latency](latency.md)), and a few of its features are missing: the tools show up as `mcp__cc__*`
and `/rewind` can't undo their edits. T3 Code and Paseo draw their interface on the local machine
and have none of these problems. Use the interface for quick checks.

The first time you open a project, Claude Code asks on the remote machine whether to trust the
project's folder there. That folder is your project, seen from the remote machine.

### Keep claudette running

A session belongs to the claudette process that started it. If the local machine sleeps or loses
the network, the session waits and picks up when it's back. If the claudette process itself ends,
for example because you closed the terminal, the session can't be picked up again, and the remote
claude stops after `detach_timeout` (12 hours by default). Background sessions (`--bg`, `/bg`,
`claude agents`) aren't available; run a long terminal session in tmux or screen on the local
machine instead.

### Your environment goes with you

Claude Code's own variables set on the local machine reach the remote claude, credentials and
provider settings included ([configuration](configuration.md#configure)). If your shell exports
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, remote sessions use that credential instead of the
remote machine's login, with the billing that goes with it. Set `forward_claude_env = false` to
keep the remote machine's login whatever your shell has. The values never show up in the remote
machine's process list.

### The log holds everything

The `log` setting writes every message between claudette and claude to a file on the local machine:
your prompts, file contents, and the values of forwarded variables. Turn it on to debug, and delete
the file afterwards.

### New files show up late in Claude Code's own reads

When you create, rename or delete a file on the local machine, it can take up to 10 seconds to
appear in what Claude Code reads by itself, such as settings, skills and `@` mentions. The tools
always see the current files.

The full list of differences from a local Claude Code is in [limitations](limitations.md).
