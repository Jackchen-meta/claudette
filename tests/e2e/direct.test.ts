import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { installRemoteServer, MOCK_API, modelRequests, onRemote, project, projectKey, remoteDir, scenario, start, type Step, until } from "./harness";

function claude(dir: string, args: string[], env: Record<string, string> = {}) {
  const log = join(mkdtempSync(join(tmpdir(), "log-")), "claudette.log");
  const proc = Bun.spawnSync(["claudette", ...args], { cwd: dir, env: { ...process.env, CLAUDETTE_LOG: log, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout.toString();
  let result: { result?: string; is_error?: boolean } = {};
  try {
    result = JSON.parse(stdout);
  } catch {
  }
  const entries = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { dir: string; line: string });
  const spawn = entries.find((e) => e.dir === "spawn")?.line ?? "";
  const hooks = entries.filter((e) => e.dir === "hook").map((e) => JSON.parse(e.line));
  return { code: proc.exitCode, result, out: `${stdout}\n${proc.stderr.toString()}`, spawn, hooks, entries };
}

const leftoverSockets = async () => {
  const count = () => onRemote("{ ls /tmp/claudette-* 2>/dev/null; grep claudette /proc/net/unix; } | wc -l");
  await until(() => count() === "0", 5_000);
  return count();
};

describe("claudette as claude, with -p", () => {
  test("tools run on the local machine; acceptEdits covers local edits; the run's sockets are cleaned up", async () => {
    const dir = project();
    const id = await scenario([
      { tool: "Write", input: { file_path: join(dir, "p.txt"), content: "from -p" } },
      { tool: "Bash", input: { command: "hostname" } },
      { text: "{{last_tool_result}}" },
    ]);
    const run = claude(dir, ["-p", `[[scenario:${id}]] go`, "--output-format", "json", "--permission-mode", "acceptEdits", "--allowedTools", "Bash"]);

    expect(run.result.result, run.out).toBe("local");
    expect(readFileSync(join(dir, "p.txt"), "utf8")).toBe("from -p");
    const [first] = await modelRequests(id);
    expect(first!.tools.filter((t) => t.startsWith("mcp__cc__")).sort()).toEqual(
      ["Bash", "Edit", "Glob", "Grep", "ListAgents", "NotebookEdit", "Read", "SendMessage", "Write"].map((t) => `mcp__cc__${t}`),
    );
    for (const builtin of ["Read", "Write", "Bash"]) expect(first!.tools).not.toContain(builtin);
    expect(first!.system).toContain(`Working directory: ${dir}`);
    expect(await leftoverSockets()).toBe("0");
    expect(run.hooks).toContainEqual({ tool: "Write", mode: "acceptEdits", decision: { behavior: "allow" } });
  });

  test("without acceptEdits, a -p run cannot edit: nobody is there to approve", async () => {
    const dir = project();
    const id = await scenario([{ tool: "Write", input: { file_path: join(dir, "no.txt"), content: "x" } }, { text: "error={{last_tool_error}}" }]);
    const run = claude(dir, ["-p", `[[scenario:${id}]] go`, "--output-format", "json"]);
    expect(run.result.result, run.out).toBe("error=true");
    expect(existsSync(join(dir, "no.txt"))).toBe(false);
  });

  test("T3 Code's investigating text generation: its tool list and Bash rules hold for the local tools", async () => {
    const dir = project({ "a.txt": "x" });
    const id = await scenario([
      { tool: "Bash", input: { command: "git log --oneline" } },
      { tool: "Bash", input: { command: "git log -o /tmp/escape" } },
      { text: "denied={{last_tool_error}}" },
    ]);
    const run = claude(dir, [
      "-p", `[[scenario:${id}]] summarize`, "--output-format", "json",
      "--tools", "Read,Grep,Glob,Bash",
      "--allowedTools", "Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*)",
      "--disallowedTools", "Bash(git * --output*),Bash(git * -o *)",
      "--disable-slash-commands", "--strict-mcp-config", "--permission-mode", "dontAsk", "--settings", "{}",
    ]);

    expect(run.result.result, run.out).toBe("denied=true");
    const requests = await modelRequests(id);
    expect(requests[0]!.tools.filter((t) => t.startsWith("mcp__cc__")).sort()).toEqual(["mcp__cc__Bash", "mcp__cc__Glob", "mcp__cc__Grep", "mcp__cc__Read"]);
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(" init");
    expect(run.hooks.map((h) => h.decision?.behavior)).toEqual(["allow", "deny"]);
  });

  test("with no local tools allowed, only the workspace, the sessions folder, the hook, the user configuration's saves, the links-and-clipboard relay and the inbox relay are served", async () => {
    const dir = project();
    const run = claude(dir, ["-p", "title please", "--output-format", "json", "--tools", ""]);
    expect(run.result.result, run.out).toBe("ok");
    expect(JSON.parse(run.spawn).sockets).toBe(6);
  });

  test("the remote claude sees the project at its folder, and nothing else of the remote machine's home", async () => {
    const dir = project({ "local.txt": "from the local machine\n" });
    onRemote("mkdir -p ~/secret && echo hidden > ~/secret/s.txt");
    onRemote(
      `cat > /tmp/probe-claude <<'EOF'
#!/bin/sh
echo "pwd=$(pwd)"
echo "file=$(cat local.txt)"
echo "secret=$(cat ~/secret/s.txt 2>/dev/null || echo denied)"
echo x > written.txt 2>/dev/null && echo "write=yes" || echo "write=no"
mkdir -p .claude && echo '{}' > .claude/probe.json && echo "claude-dir=yes"
touch ~/escaped 2>/dev/null
EOF
chmod 755 /tmp/probe-claude`,
    );
    const run = Bun.spawnSync(["claudette", "-p", "hi"], { cwd: dir, env: { ...process.env, CLAUDETTE_REMOTE_CLAUDE: "/tmp/probe-claude" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const out = run.stdout.toString();

    expect(out, run.stderr.toString()).toContain(`pwd=${onRemote(`cd ${remoteDir(dir)} && pwd`)}`);
    expect(out).toContain("file=from the local machine");
    expect(out).toContain("secret=denied");
    expect(out).toContain("write=no");
    expect(out).toContain("claude-dir=yes");
    expect(existsSync(join(dir, "written.txt"))).toBe(false);
    expect(readFileSync(join(dir, ".claude", "probe.json"), "utf8")).toBe("{}\n");
    expect(onRemote("ls ~/escaped 2>/dev/null | wc -l")).toBe("0");
    expect(onRemote(`ls -A ${remoteDir(dir)}`)).toBe("");
    expect(await leftoverSockets()).toBe("0");
  });

  test("a stdio MCP server from --mcp-config runs on the local machine, its stderr goes to the log and not the terminal, and its prompt runs as a slash command", async () => {
    const dir = project();
    const id = await scenario([{ tool: "where", input: {} }, { text: "{{last_tool_result}}" }]);
    const config = { mcpServers: { local: { type: "stdio", command: "bun", args: ["/app/fixtures/stdio-mcp.ts"] } } };
    const mcp = ["--mcp-config", JSON.stringify(config), "--strict-mcp-config"];
    const run = claude(dir, ["-p", `[[scenario:${id}]] where`, "--output-format", "json", ...mcp, "--allowedTools", "mcp__local__where"], { ENABLE_TOOL_SEARCH: "false" });
    expect(run.result.result, run.out).toBe(`stdio-server-on:local cwd:${dir}`);
    expect(run.out).not.toContain("local-stdio-banner");
    expect(run.entries.some((e) => e.dir === "mcp-stderr:local" && e.line === "local-stdio-banner")).toBe(true);

    const prompt = claude(dir, ["-p", "/mcp__local__local-prompt", "--output-format", "json", ...mcp]);
    expect(prompt.code, prompt.out).toBe(0);
    const all = (await (await fetch(`${MOCK_API}/_log`)).json()) as { messages: unknown[] }[];
    expect(all.some((r) => JSON.stringify(r.messages).includes("prompt-from-local"))).toBe(true);
  });

  test("a local server's roots are the local project, and its elicitation reaches claude, which cancels it with nobody to ask", async () => {
    const dir = project();
    const id = await scenario([{ tool: "roots", input: {} }, { tool: "ask", input: {} }, { text: "{{last_tool_result}}" }]);
    const config = { mcpServers: { local: { type: "stdio", command: "bun", args: ["/app/fixtures/stdio-mcp.ts"] } } };
    const run = claude(dir, ["-p", `[[scenario:${id}]] roots`, "--output-format", "json", "--mcp-config", JSON.stringify(config), "--strict-mcp-config", "--allowedTools", "mcp__local__roots,mcp__local__ask"], { ENABLE_TOOL_SEARCH: "false" });

    expect(run.result.result, run.out).toBe("elicited:cancel:");
    const requests = await modelRequests(id);
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(`roots:file://${realpathSync(dir)}`);
  });

  test("a session an SDK host (T3 Code) started continues from the terminal with --resume", async () => {
    const dir = project();
    const id = await scenario([{ text: "turn-done" }]);
    const host = start(dir);
    const first = await host.turn(`[[scenario:${id}]] the codeword is quince`);
    await host.close();

    const run = claude(dir, ["-p", "--resume", first.session_id, `[[scenario:${id}]] what was it?`, "--output-format", "json"]);
    expect(run.result.result, run.out).toBe("turn-done");
    expect(JSON.stringify((await modelRequests(id)).at(-1)!.messages)).toContain("quince");
  });

  test("sessions live on the local machine: --continue picks up the last one, and the remote machine's earlier ones move to the local machine", async () => {
    const dir = project();
    const folder = `$(mkdir -p ${remoteDir(dir)} && cd ${remoteDir(dir)} && pwd -P | sed 's/[^a-zA-Z0-9]/-/g')`;
    onRemote(`P=~/.claude/projects/${folder}; mkdir -p "$P" && echo '{"type":"summary"}' > "$P/kept-on-remote.jsonl"`);
    const id = await scenario([{ text: "turn-done" }]);
    const first = claude(dir, ["-p", `[[scenario:${id}]] the fruit is loquat`, "--output-format", "json"]);
    expect(first.result.result, first.out).toBe("turn-done");

    const local = join(homedir(), ".claude", "projects", projectKey(dir));
    expect(readFileSync(join(local, "kept-on-remote.jsonl"), "utf8")).toBe('{"type":"summary"}\n');
    const sessions = readdirSync(local).filter((f) => f.endsWith(".jsonl") && f !== "kept-on-remote.jsonl");
    expect(sessions).toHaveLength(1);
    expect(readFileSync(join(local, sessions[0]!), "utf8")).toContain(`"cwd":"${dir}"`);
    expect(onRemote("find ~/.claude/projects -name '*.jsonl' | wc -l")).toBe("0");

    const next = claude(dir, ["-p", "--continue", `[[scenario:${id}]] which fruit?`, "--output-format", "json"]);
    expect(next.result.result, next.out).toBe("turn-done");
    expect(JSON.stringify((await modelRequests(id)).at(-1)!.messages)).toContain("loquat");
    expect(readdirSync(local).filter((f) => f.endsWith(".jsonl"))).toHaveLength(2);
  });
});

const FIXTURE = "/app/fixtures/stdio-mcp.ts";

const mcp = (dir: string, ...args: string[]) => {
  const run = Bun.spawnSync(["claudette", "mcp", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: `${run.stdout}${run.stderr}` };
};

describe("MCP servers: all configured on the local machine, each running where it says", () => {
  test("an approved .mcp.json server runs on the local machine; an unapproved one runs nowhere", async () => {
    const servers = { where: { command: "bun", args: [FIXTURE] }, unapproved: { command: "bun", args: [FIXTURE] } };
    const dir = project({ ".mcp.json": JSON.stringify({ mcpServers: servers }), ".claude/settings.local.json": JSON.stringify({ enabledMcpjsonServers: ["where"] }) });
    const id = await scenario([{ tool: "where", input: {} }, { text: "{{last_tool_result}}" }]);
    const run = claude(dir, ["-p", `[[scenario:${id}]] where`, "--output-format", "json", "--allowedTools", "mcp__where__where"], { ENABLE_TOOL_SEARCH: "false" });

    expect(run.result.result, run.out).toBe(`stdio-server-on:local cwd:${dir}`);
    const [first] = await modelRequests(id);
    expect(first!.tools.filter((t) => t.startsWith("mcp__unapproved__"))).toEqual([]);
  });

  test("a server set to run remotely runs on the remote machine, with its secrets kept off the command line; the remote machine's own servers never start", async () => {
    const server = installRemoteServer();
    onRemote(`claude mcp add --scope user remote-own -- node ${server} >/dev/null 2>&1`);
    try {
      const dir = project();
      const token = `tok-${Math.random().toString(36).slice(2)}`;
      const add = mcp(dir, "add", "--remote", "-e", `TOKEN=${token}`, "--", "remote-where", "node", server);
      expect(add.code, add.out).toBe(0);
      expect(mcp(dir, "list").out).toMatch(/^remote-where: .*✔ Connected$/m);

      const id = await scenario([{ tool: "where", input: {} }, { text: "{{last_tool_result}}" }]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] where`, "--output-format", "json", "--allowedTools", "mcp__remote-where__where"], { ENABLE_TOOL_SEARCH: "false" });
      expect(run.result.result, run.out).toBe(`stdio-server-on:remote token:${token}`);
      expect(run.spawn).not.toContain(token);
      const [first] = await modelRequests(id);
      expect(first!.tools.filter((t) => t.startsWith("mcp__"))).toContain("mcp__remote-where__where");
      expect(first!.tools.filter((t) => t.startsWith("mcp__remote-own__"))).toEqual([]);
      expect(await leftoverSockets()).toBe("0");

      expect(mcp(dir, "remove", "remote-where").code).toBe(0);
      expect(mcp(dir, "get", "remote-where").code).not.toBe(0);
    } finally {
      onRemote("claude mcp remove --scope user remote-own >/dev/null 2>&1");
    }
  });

  test("a remote http server is checked on the remote machine and reported connected", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const server = `require("http").createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => {
  if (q.method !== "POST") { r.writeHead(405); return r.end(); }
  const m = JSON.parse(b);
  if (m.id === undefined) { r.writeHead(202); return r.end(); }
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "remote-http", version: "1" } } : m.method === "tools/list" ? { tools: [] } : {};
  r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
}); }).listen(${port}, "127.0.0.1");`;
    onRemote(`cat > /tmp/http-mcp.cjs <<'EOF'\n${server}\nEOF\nnohup node /tmp/http-mcp.cjs >/dev/null 2>&1 &`);
    const dir = project();
    try {
      const url = `http://localhost:${port}/mcp`;
      expect(mcp(dir, "add", "--remote", "--transport", "http", "remote-http", url).code).toBe(0);
      expect(await until(() => /^remote-http: .*✔ Connected$/m.test(mcp(dir, "list").out), 10_000), mcp(dir, "list").out).toBe(true);
    } finally {
      mcp(dir, "remove", "remote-http");
      onRemote("pkill -f /tmp/http-mcp.cjs; rm -f /tmp/http-mcp.cjs");
    }
  });

  test("project scope writes the local machine's .mcp.json and approves it here", () => {
    const dir = project();
    const add = mcp(dir, "add", "--scope", "project", "proj-server", "--", "bun", FIXTURE);
    expect(add.code, add.out).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers["proj-server"]).toMatchObject({ command: "bun", args: [FIXTURE] });
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8")).enabledMcpjsonServers).toEqual(["proj-server"]);
    expect(mcp(dir, "add", "--scope", "project", "--remote", "x", "y").code).not.toBe(0);
  });

  test("a headersHelper runs on the local machine for each connection, and its token reaches the local http server", async () => {
    const token = `helper-${Math.random().toString(36).slice(2)}`;
    const http = Bun.spawn(["bun", "/app/fixtures/http-mcp-server.ts", token], { stdout: "pipe" });
    try {
      const reader = http.stdout.getReader();
      const url = new TextDecoder().decode((await reader.read()).value).trim();
      const dir = project({ "token.sh": `touch headers-helper-ran && printf '{"Authorization":"Bearer ${token}"}'` });
      const helperRun = join(dir, "headers-helper-ran");
      const add = mcp(dir, "add-json", "helped", JSON.stringify({ type: "http", url, headersHelper: "sh ./token.sh" }));
      expect(add.code, add.out).toBe(0);
      const list = mcp(dir, "list");
      expect(list.code, list.out).toBe(0);
      expect(existsSync(helperRun)).toBe(true);
      rmSync(helperRun);

      const id = await scenario([{ tool: "whoami", input: {} }, { text: "{{last_tool_result}}" }]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] who`, "--output-format", "json", "--allowedTools", "mcp__helped__whoami"], { ENABLE_TOOL_SEARCH: "false" });
      expect(run.result.result, run.out).toBe("http-server-on:local");
      expect(existsSync(helperRun)).toBe(true);
      expect(run.spawn).not.toContain(token);
      expect(mcp(dir, "remove", "helped").code).toBe(0);
    } finally {
      http.kill();
    }
  });

  test("an OAuth server signs in on the local machine with claude mcp login, its tool calls carry the token, and logout signs out", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const example = "/app/node_modules/@modelcontextprotocol/sdk/dist/esm/examples/server/simpleStreamableHttp.js";
    const server = Bun.spawn(["bun", example, "--oauth"], { env: { ...process.env, MCP_PORT: String(port), MCP_AUTH_PORT: String(port + 1) }, stdout: "pipe", stderr: "ignore" });
    try {
      const url = `http://localhost:${port}/mcp`;
      const logs = server.stdout.getReader();
      let started = "";
      while (!started.includes(`MCP Streamable HTTP Server listening on port ${port}`)) {
        const chunk = await logs.read();
        if (chunk.done) throw new Error(`the OAuth example server did not start: ${started}`);
        started += new TextDecoder().decode(chunk.value);
      }
      void (async () => {
        while (!(await logs.read()).done);
      })();
      const dir = project();
      expect(mcp(dir, "add", "--transport", "http", "demo", url).code).toBe(0);
      const tool = "mcp__demo__greet";
      const greet = async () => {
        const id = await scenario([{ tool: "greet", input: { name: "quince" } }, { text: "error={{last_tool_error}} {{last_tool_result}}" }]);
        const run = claude(dir, ["-p", `[[scenario:${id}]] greet`, "--output-format", "json", "--allowedTools", tool], { ENABLE_TOOL_SEARCH: "false" });
        expect(run.code, run.out).toBe(0);
        const [first] = await modelRequests(id);
        return { run, offered: first!.tools.includes(tool) };
      };
      expect((await greet()).offered).toBe(false);

      const login = Bun.spawn(["claudette", "mcp", "login", "demo", "--no-browser"], { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const reader = login.stdout.getReader();
      let printed = "";
      let authorize: RegExpMatchArray | null;
      while (!(authorize = printed.match(/https?:\/\/\S+authorize\S+/))) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`login exited before giving an authorization URL: ${printed}`);
        printed += new TextDecoder().decode(chunk.value);
      }
      await fetch(authorize[0]);
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        printed += new TextDecoder().decode(chunk.value);
      }
      expect(await login.exited, printed).toBe(0);

      const { run, offered } = await greet();
      expect(offered).toBe(true);
      expect(run.result.result, run.out).toStartWith("error=false");
      expect(run.result.result, run.out).toContain("quince");

      const logout = mcp(dir, "logout", "demo");
      expect(logout.code, logout.out).toBe(0);
      expect((await greet()).offered).toBe(false);
    } finally {
      server.kill();
    }
  });

  test("user and local scope land in the local machine's ~/.claude.json, where a local claude keeps them, and the server runs", async () => {
    const claudeJson = join(homedir(), ".claude.json");
    const before = existsSync(claudeJson) ? readFileSync(claudeJson, "utf8") : undefined;
    writeFileSync(claudeJson, JSON.stringify({ theme: "dark", projects: {} }));
    try {
      const dir = project();
      expect(mcp(dir, "add", "--scope", "user", "user-where", "--", "bun", FIXTURE).code).toBe(0);
      const add = mcp(dir, "add", "local-where", "--", "bun", FIXTURE);
      expect(add.code, add.out).toBe(0);
      const saved = JSON.parse(readFileSync(claudeJson, "utf8"));
      expect(saved.theme).toBe("dark");
      expect(saved.mcpServers["user-where"]).toMatchObject({ command: "bun", args: [FIXTURE] });
      expect(saved.projects[realpathSync(dir)].mcpServers["local-where"]).toMatchObject({ command: "bun", args: [FIXTURE] });

      const id = await scenario([{ tool: "where", input: {} }, { text: "{{last_tool_result}}" }]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] where`, "--output-format", "json", "--allowedTools", "mcp__local-where__where"], { ENABLE_TOOL_SEARCH: "false" });
      expect(run.result.result, run.out).toBe(`stdio-server-on:local cwd:${dir}`);

      expect(mcp(dir, "remove", "local-where").code).toBe(0);
      expect(mcp(dir, "remove", "user-where").code).toBe(0);
      const removed = JSON.parse(readFileSync(claudeJson, "utf8"));
      expect(removed.mcpServers?.["user-where"]).toBeUndefined();
      expect(removed.projects?.[realpathSync(dir)]?.mcpServers?.["local-where"]).toBeUndefined();
      writeFileSync(claudeJson, "{ not json");
      expect(mcp(dir, "add", "--scope", "user", "x", "--", "y").code).not.toBe(0);
      expect(readFileSync(claudeJson, "utf8")).toBe("{ not json");
    } finally {
      if (before === undefined) rmSync(claudeJson, { force: true });
      else writeFileSync(claudeJson, before);
    }
  });
});

describe("plugins: Claude Code's own installer, working on the local machine's store", () => {
  test("claude plugin installs from a local marketplace into the local machine's ~/.claude, and the next session loads it", async () => {
    const claudeDir = join(homedir(), ".claude");
    const settingsFile = join(claudeDir, "settings.json");
    const before = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : undefined;
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ env: { KEPT: "1" } }, null, 2));
    const market = project({
      ".claude-plugin/marketplace.json": JSON.stringify({ name: "market", owner: { name: "me" }, plugins: [{ name: "lint", source: "./plugins/lint", description: "d" }] }),
      "plugins/lint/.claude-plugin/plugin.json": JSON.stringify({ name: "lint", version: "1.0.0" }),
      "plugins/lint/skills/installed-skill/SKILL.md": "---\nname: installed-skill\ndescription: Installed through claudette\n---\nhi\n",
    });
    const plugin = (...args: string[]) => {
      const run = Bun.spawnSync(["claudette", "plugin", ...args], { cwd: market, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return { code: run.exitCode, out: `${run.stdout}${run.stderr}` };
    };
    try {
      const added = plugin("marketplace", "add", "./");
      expect(added.code, added.out).toBe(0);
      const installed = plugin("install", "lint@market");
      expect(installed.code, installed.out).toBe(0);

      const registry = JSON.parse(readFileSync(join(claudeDir, "plugins/installed_plugins.json"), "utf8"));
      const installPath = registry.plugins["lint@market"][0].installPath;
      expect(installPath).toBe(join(claudeDir, "plugins/cache/market/lint/1.0.0"));
      expect(existsSync(join(installPath, "skills/installed-skill/SKILL.md"))).toBe(true);
      const known = JSON.parse(readFileSync(join(claudeDir, "plugins/known_marketplaces.json"), "utf8"));
      expect(known.market.source.path).toBe(market);
      const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
      expect(settings.enabledPlugins).toEqual({ "lint@market": true });
      expect(settings.extraKnownMarketplaces.market.source.path).toBe(market);
      expect(settings.env).toEqual({ KEPT: "1" });
      expect(plugin("list").out).toContain("lint@market");
      expect(onRemote("ls ~/.claude/plugins/cache 2>/dev/null; ls -d /tmp/claudette-*.store 2>/dev/null")).toBe("");

      const dir = project();
      const id = await scenario([{ text: "done" }]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] hi`, "--output-format", "json"]);
      expect(run.result.result, run.out).toBe("done");
      expect(JSON.stringify((await modelRequests(id))[0])).toContain("installed-skill");
    } finally {
      rmSync(join(claudeDir, "plugins"), { recursive: true, force: true });
      if (before === undefined) rmSync(settingsFile, { force: true });
      else writeFileSync(settingsFile, before);
    }
  });
});

const fakeFirefox = (route: "proxy" | "direct") => `#!/usr/bin/env bun
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
const proxyServer = args.find((a) => a.startsWith("--proxy-server="));
const profile = proxyServer ? null : args[args.indexOf("--profile") + 1];
const prefs = profile ? Object.fromEntries([...fs.readFileSync(profile + "/user.js", "utf8").matchAll(/user_pref\\("([^"]+)", (.*)\\);/g)].map((m) => [m[1], JSON.parse(m[2])])) : {};
const port = proxyServer ? Number(proxyServer.split(":").pop()) : prefs["network.proxy.socks_port"];
const get = (url) => {
  const { promise, resolve } = Promise.withResolvers();
  const direct = ${route === "direct"};
  const sock = direct ? net.connect(Number(url.port), url.hostname) : net.connect(port, "127.0.0.1");
  const request = "GET " + url.pathname + url.search + " HTTP/1.0\\r\\nHost: " + url.host + "\\r\\n\\r\\n";
  let stage = direct ? 2 : 0, buf = Buffer.alloc(0);
  sock.on("connect", () => sock.write(direct ? request : Buffer.from([5, 1, 0])));
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (stage === 0 && buf.length >= 2) { stage = 1; buf = buf.subarray(2); const h = Buffer.from(url.hostname); const p = Number(url.port || 80);
      sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([p >> 8, p & 255])])); }
    if (stage === 1 && buf.length >= 10) { stage = 2; buf = buf.subarray(10); sock.write(request); }
  });
  sock.on("error", (e) => resolve("error:" + e.code));
  sock.on("end", () => resolve(buf.toString()));
  return promise;
};
let response = await get(new URL(args.at(-1)));
const location = /^Location: (.*)$/im.exec(response);
if (location) response = await get(new URL(location[1].trim()));
fs.writeFileSync(process.env.FAKE_BROWSER_OUT, JSON.stringify({ args, tz: process.env.TZ, prefs, persona: process.env.CAMOU_CONFIG ? JSON.parse(process.env.CAMOU_CONFIG) : null, fonts: process.env.FONTCONFIG_FILE ? fs.readFileSync(process.env.FONTCONFIG_FILE, "utf8") : null, page: response.split("\\r\\n\\r\\n").slice(1).join("") || response }));
`;
const CONFIG = join(homedir(), ".config/claudette/config.toml");
const MANAGED = join(homedir(), ".config/claudette/browser/camoufox");
const installManaged = (route: "proxy" | "direct") => {
  mkdirSync(MANAGED, { recursive: true });
  writeFileSync(join(MANAGED, "application.ini"), "[App]\nVersion=159.0-beta.43\n");
  writeFileSync(join(MANAGED, "camoufox-bin"), fakeFirefox(route), { mode: 0o755 });
  for (const group of ["L", "M"]) mkdirSync(join(MANAGED, "fonts", group), { recursive: true });
  writeFileSync(join(MANAGED, "fonts/groups.json"), JSON.stringify({ readBy: { lin: ["L"], mac: ["M"] } }));
  mkdirSync(join(MANAGED, "fontconfig/linux"), { recursive: true });
  writeFileSync(join(MANAGED, "fontconfig/linux/fonts.conf"), '<fontconfig><dir prefix="cwd">fonts</dir></fontconfig>');
};
const openLinks = (mode: "managed" | "installed" = "managed") => {
  mkdirSync(join(homedir(), ".config/claudette"), { recursive: true });
  writeFileSync(CONFIG, `browser = "${mode}"\n`);
};
const resetLinks = () => {
  rmSync(CONFIG, { force: true });
  rmSync(MANAGED, { recursive: true, force: true });
};

describe("links the remote claude opens", () => {
  test("$BROWSER opens them on the local machine, in claudette's managed browser, whose traffic leaves from the remote machine; other kinds of link are refused", async () => {
    const server = installRemoteServer();
    onRemote(`nohup node -e 'require("http").createServer((q, r) => r.end("served-by:" + require("os").hostname() + q.url)).listen(8765, "127.0.0.1")' >/dev/null 2>&1 &`);
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    installManaged("proxy");
    openLinks();
    const out = join(bin, "opened.json");
    const dir = project();
    try {
      expect(mcp(dir, "add", "--remote", "-e", "TZ=Pacific/Auckland", "--", "opener", "node", server).code).toBe(0);
      const id = await scenario([
        { tool: "open", input: { url: "http://localhost:8765/callback?code=1" } },
        { tool: "open", input: { url: "http://example.com/login" } },
        { text: "{{last_tool_result}}" },
      ]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] open`, "--output-format", "json", "--allowedTools", "mcp__opener__open"], {
        ENABLE_TOOL_SEARCH: "false",
        FAKE_BROWSER_OUT: out,
      });
      expect(run.result.result, run.out).toMatch(/^status:1 .*plain http/);
      expect(await until(() => existsSync(out), 15_000)).toBe(true);
      const opened = JSON.parse(readFileSync(out, "utf8")) as { args: string[]; tz: string; prefs: Record<string, unknown>; persona: Record<string, unknown>; fonts: string; page: string };
      expect(opened.page).toBe(`served-by:${onRemote("hostname")}/callback?code=1`);
      expect(opened.prefs["network.proxy.socks_remote_dns"]).toBe(true);
      expect(opened.prefs["network.proxy.allow_hijacking_localhost"]).toBe(true);
      expect(opened.prefs["media.peerconnection.ice.proxy_only"]).toBe(true);
      expect(opened.tz).toBe("Pacific/Auckland");
      expect(opened.persona["navigator.platform"]).toMatch(/^Linux /);
      expect(opened.persona["navigator.userAgent"]).toMatch(/^Mozilla\/5\.0 \(X11; Linux .*Firefox\//);
      expect(opened.persona.timezone).toBe("Pacific/Auckland");
      expect(opened.fonts).toBe(`<fontconfig><dir>${join(MANAGED, "fonts/L")}</dir></fontconfig>`);
      expect(opened.prefs["intl.accept_languages"]).toBe("en-US, en");
      expect(opened.args.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
      expect(await until(() => Bun.spawnSync(["pgrep", "-f", "--", "-D 127.0.0.1:"]).stdout.toString().trim() === "", 5_000)).toBe(true);
      expect(await leftoverSockets()).toBe("0");
    } finally {
      resetLinks();
      mcp(dir, "remove", "opener");
      onRemote("pkill -f 'listen(8765'");
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("+browser opens a page in the managed browser through the remote machine without any session, ends when the window goes away, and asks for a browser when none is chosen", async () => {
    onRemote(`nohup node -e 'require("http").createServer((q, r) => r.end("served-by:" + require("os").hostname() + q.url)).listen(8767, "127.0.0.1")' >/dev/null 2>&1 &`);
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    const out = join(bin, "opened.json");
    try {
      const none = Bun.spawnSync(["claudette", "+browser"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      expect(none.exitCode).toBe(1);
      expect(none.stderr.toString()).toContain("No browser is chosen for the remote machine's links. Choose one with `claudette +setup`.");
      installManaged("proxy");
      openLinks();
      const run = Bun.spawnSync(["claudette", "+browser", "http://localhost:8767/dashboard"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, FAKE_BROWSER_OUT: out }, timeout: 60_000 });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const opened = JSON.parse(readFileSync(out, "utf8")) as { page: string };
      expect(opened.page).toBe(`served-by:${onRemote("hostname")}/dashboard`);
      expect(await until(() => Bun.spawnSync(["pgrep", "-f", "--", "-D 127.0.0.1:"]).stdout.toString().trim() === "", 5_000)).toBe(true);
    } finally {
      resetLinks();
      onRemote("pkill -f 'listen(8767'");
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("until links are set to open here they are left to the remote programs; a Firefox that skips the remote machine's connection gets no link, and a missing one opens nothing", async () => {
    const server = installRemoteServer();
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    const out = join(bin, "opened.json");
    const dir = project();
    const takeover = 'echo "BROWSER=${BROWSER:-unset}"; case "$(command -v xdg-open)" in *.bin/xdg-open) echo "xdg-open=claudette" ;; *) echo "xdg-open=own" ;; esac';
    const run = async (steps: Step[]) => {
      rmSync(out, { force: true });
      const id = await scenario([...steps, { text: "{{last_tool_result}}" }]);
      return claude(dir, ["-p", `[[scenario:${id}]] go`, "--output-format", "json", "--allowedTools", "mcp__opener__open", "mcp__opener__run"], {
        ENABLE_TOOL_SEARCH: "false",
        FAKE_BROWSER_OUT: out,
      });
    };
    const open = () => run([{ tool: "open", input: { url: "https://example.com/authorize?state=secret" } }]);
    try {
      expect(mcp(dir, "add", "--remote", "--", "opener", "node", server).code).toBe(0);
      installManaged("proxy");
      const unchosen = await run([{ tool: "run", input: { command: takeover } }]);
      expect(unchosen.result.result, unchosen.out).toBe("BROWSER=unset\nxdg-open=own\n");

      openLinks();
      const chosen = await run([{ tool: "run", input: { command: takeover } }]);
      expect(chosen.result.result, chosen.out).toMatch(/^BROWSER=.*claudette-browser\nxdg-open=claudette\n$/);

      installManaged("direct");
      const direct = await open();
      expect(direct.result.result, direct.out).toMatch(/^status:1 .*did not come through this machine/);
      const tried = JSON.parse(readFileSync(out, "utf8"));
      expect(tried.page).toMatch(/^error:/);
      expect(tried.page).not.toContain("example.com");

      rmSync(MANAGED, { recursive: true, force: true });
      const gone = await open();
      expect(gone.result.result, gone.out).toMatch(/^status:1 .*claudette's managed browser isn't downloaded or is out of date; download it with `claudette \+setup`/);
    } finally {
      resetLinks();
      mcp(dir, "remove", "opener");
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("set to the installed browser, a link opens in a profile of its own in the local machine's default Chromium, through the remote machine, so the remote machine's localhost is reachable; the proxy stops when the session ends", async () => {
    const server = installRemoteServer();
    onRemote(`nohup node -e 'require("http").createServer((q, r) => r.end("served-by:" + require("os").hostname() + q.url)).listen(8766, "127.0.0.1")' >/dev/null 2>&1 &`);
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    const out = join(bin, "opened.json");
    const chrome = join(bin, "chrome");
    mkdirSync(chrome);
    writeFileSync(join(chrome, "chrome"), fakeFirefox("proxy"), { mode: 0o755 });
    writeFileSync(join(chrome, "icudtl.dat"), "");
    mkdirSync(join(bin, "data/applications"), { recursive: true });
    writeFileSync(join(bin, "data/applications/stand-in-chrome.desktop"), `[Desktop Entry]\nType=Application\nName=Chrome\nExec=${join(chrome, "chrome")} %U\n`);
    writeFileSync(join(bin, "xdg-settings"), "#!/bin/sh\necho stand-in-chrome.desktop\n", { mode: 0o755 });
    openLinks("installed");
    const dir = project();
    const link = "http://localhost:8766/callback?code=1";
    const proxy = () => Bun.spawnSync(["pgrep", "-f", "--", "-D 127.0.0.1:"]).stdout.toString().trim();
    try {
      expect(mcp(dir, "add", "--remote", "--", "opener", "node", server).code).toBe(0);
      const id = await scenario([{ tool: "open", input: { url: link } }, { text: "{{last_tool_result}}" }]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] open`, "--output-format", "json", "--allowedTools", "mcp__opener__open"], {
        ENABLE_TOOL_SEARCH: "false",
        PATH: `${bin}:${process.env.PATH}`,
        XDG_DATA_HOME: join(bin, "data"),
        FAKE_BROWSER_OUT: out,
      });
      expect(run.result.result, run.out).toMatch(/^status:0/);
      const opened = JSON.parse(readFileSync(out, "utf8")) as { args: string[]; page: string };
      expect(opened.page).toBe(`served-by:${onRemote("hostname")}/callback?code=1`);
      expect(opened.args).toContain("--proxy-bypass-list=<-loopback>");
      const profile = opened.args.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
      expect(profile).toMatch(/\.config\/claudette\/browser\/browser-[0-9a-f]{8}-[0-9a-f]{12}$/);
      expect(JSON.parse(readFileSync(join(profile, "Default/Preferences"), "utf8")).webrtc.ip_handling_policy).toBe("disable_non_proxied_udp");
      expect(existsSync(MANAGED)).toBe(false);
      expect(await until(() => proxy() === "", 5_000)).toBe(true);
    } finally {
      resetLinks();
      mcp(dir, "remove", "opener");
      onRemote("pkill -f 'listen(8766'");
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("the proxy outlives the session that started it while another session to the same machine still runs", async () => {
    const server = installRemoteServer();
    onRemote(`nohup node -e 'require("http").createServer((q, r) => r.end("served-by:" + require("os").hostname() + q.url)).listen(8765, "127.0.0.1")' >/dev/null 2>&1 &`);
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    installManaged("proxy");
    openLinks();
    const dir = project();
    const proxy = () => Bun.spawnSync(["pgrep", "-f", "--", "-D 127.0.0.1:"]).stdout.toString().trim();
    const session = async (name: string, steps: Step[]) => {
      const id = await scenario([...steps, { text: `${name} done` }]);
      return Bun.spawn(["claudette", "-p", `[[scenario:${id}]] go`, "--output-format", "json", "--allowedTools", "mcp__opener__open", "Bash"], {
        cwd: dir,
        env: { ...process.env, ENABLE_TOOL_SEARCH: "false", FAKE_BROWSER_OUT: join(bin, `${name}.json`) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    };
    try {
      expect(mcp(dir, "add", "--remote", "--", "opener", "node", server).code).toBe(0);
      const first = await session("first", [{ tool: "open", input: { url: "http://localhost:8765/first" } }, { tool: "Bash", input: { command: "sleep 2", description: "wait" } }]);
      expect(await until(() => existsSync(join(bin, "first.json")), 15_000)).toBe(true);
      const started = proxy();
      expect(started).not.toBe("");
      const second = await session("second", [{ tool: "open", input: { url: "http://localhost:8765/second" } }, { tool: "Bash", input: { command: "sleep 8", description: "wait" } }]);
      expect(await until(() => existsSync(join(bin, "second.json")), 15_000)).toBe(true);
      expect(await first.exited).toBe(0);
      expect(proxy()).toBe(started);
      expect(await second.exited).toBe(0);
      expect(await until(() => proxy() === "", 5_000)).toBe(true);
      for (const name of ["first", "second"]) {
        expect(JSON.parse(readFileSync(join(bin, `${name}.json`), "utf8")).page).toBe(`served-by:${onRemote("hostname")}/${name}`);
      }
    } finally {
      resetLinks();
      mcp(dir, "remove", "opener");
      onRemote("pkill -f 'listen(8765'");
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("the remote claude sees no ssh session", () => {
  test("a session and Claude Code's own commands run without ssh's variables, and pbcopy and pbpaste on the remote machine reach the local clipboard", async () => {
    expect(Number(onRemote("env | grep -c '^SSH_'"))).toBeGreaterThan(0);
    const server = installRemoteServer();
    const bin = mkdtempSync(join(tmpdir(), "bin-"));
    const clipboard = join(bin, "clipboard");
    writeFileSync(join(bin, "xclip"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = -o ] && exec cat "${clipboard}"; done\ncat > "${clipboard}"\n`, { mode: 0o755 });
    writeFileSync(clipboard, "from-local");
    const dir = project();
    const env = { ENABLE_TOOL_SEARCH: "false", PATH: `${bin}:${process.env.PATH}`, DISPLAY: ":0" };
    try {
      expect(mcp(dir, "add", "--remote", "--", "runner", "node", server).code).toBe(0);
      const id = await scenario([
        { tool: "run", input: { command: "echo ssh:$(env | grep -c '^SSH_'); echo pasted:$(pbpaste); printf from-remote | pbcopy && echo copied" } },
        { text: "{{last_tool_result}}" },
      ]);
      const run = claude(dir, ["-p", `[[scenario:${id}]] run`, "--output-format", "json", "--allowedTools", "mcp__runner__run"], env);
      expect(run.result.result, run.out).toBe("ssh:0\npasted:from-local\ncopied\n");
      expect(readFileSync(clipboard, "utf8")).toBe("from-remote");

      onRemote(`printf '#!/bin/sh\\necho ssh:$(env | grep -c "^SSH_") browser:\${BROWSER:+set}\\n' > /tmp/env-claude && chmod 755 /tmp/env-claude`);
      const passthrough = () => Bun.spawnSync(["claudette", "doctor"], { cwd: dir, env: { ...process.env, ...env, CLAUDETTE_REMOTE_CLAUDE: "/tmp/env-claude" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const unchosen = passthrough();
      expect(unchosen.stdout.toString(), unchosen.stderr.toString()).toContain("ssh:0 browser:\n");
      installManaged("proxy");
      openLinks();
      const chosen = passthrough();
      expect(chosen.stdout.toString(), chosen.stderr.toString()).toContain("ssh:0 browser:set");
    } finally {
      resetLinks();
      mcp(dir, "remove", "runner");
      onRemote("rm -f /tmp/env-claude");
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
