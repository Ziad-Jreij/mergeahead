// Agent integrations, offline: the per-agent adapters (hooks/agents.js), what
// `ahead init --agent ...` writes and removes (bin/setup.js), and the mirror's
// liveness check. The hooks themselves run end to end, Cursor included, in
// test/agent-mode.js against a real `ahead up`.

import { spawnSync, spawn } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const TMP = mkdtempSync(join(tmpdir(), "ahead-agents-"));
// The hooks tell agents apart by these (hooks/agents.js agentFrom, hooks/host.sh).
// Running the tests from inside an agent or an editor must not change what they see.
for (const k of ["AHEAD_AGENT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "COPILOT_CLI", "COPILOT_ALLOW_ALL", "CURSOR_VERSION"]) delete process.env[k];
let passed = 0;
class CheckFailed extends Error {}
function assert(cond, label) {
  if (!cond) {
    console.error(`✗ ${label}`);
    throw new CheckFailed(label);
  }
  passed++;
  console.log(`✓ ${label}`);
}

async function adapterCase() {
  const { normalizePreEdit, renderPreEdit, renderSessionStart, renderPostEdit, sessionDir, agentFrom } = await import("../hooks/agents.js");

  assert(agentFrom({}) === "claude" && agentFrom({ AHEAD_AGENT: "Cursor" }) === "cursor" && agentFrom({ AHEAD_AGENT: "nope" }) === "claude", "the agent comes from AHEAD_AGENT, defaulting to Claude Code");

  const claude = { tool_name: "Edit", tool_input: { file_path: "/r/a.py", old_string: "x", new_string: "y" } };
  assert(normalizePreEdit("claude", claude) === claude, "Claude Code input passes through unchanged");

  const base = { conversation_id: "c", hook_event_name: "preToolUse", tool_name: "Write", workspace_roots: ["/repo"] };
  const n = (input, extra = {}) => normalizePreEdit("cursor", { ...base, ...extra, tool_input: input });
  const e = n({ file_path: "/repo/a.py", old_string: "x", new_string: "y" });
  assert(e.tool_name === "Edit" && e.tool_input.old_string === "x" && e.session_id === "c", "Cursor old_string/new_string reads as an Edit");
  assert(n({ filePath: "/repo/a.py", oldString: "x", newString: "y" }).tool_name === "Edit", "Cursor camelCase fields are read too");
  const w = n({ path: "src/a.py", contents: "all" });
  assert(w.tool_name === "Write" && w.tool_input.file_path === "/repo/src/a.py", "Cursor contents reads as a Write; a relative path resolves against the workspace");
  assert(n({ target_file: "/repo/a.py", edits: [{ old_string: "a", new_string: "b" }] }).tool_name === "MultiEdit", "Cursor edits[] reads as a MultiEdit");
  const u = n({ file_path: "/repo/a.py", code_edit: "new code" });
  assert(u.tool_name === "Unknown" && u.tool_input.new_string === "new code", "a Cursor edit without old text is kept unplaced, with its new text for the contract check");
  assert(normalizePreEdit("cursor", { ...base, tool_input: JSON.stringify({ file_path: "/repo/a.py", content: "x" }) }).tool_name === "Write", "a Cursor tool_input sent as a JSON string is parsed");
  for (const tool of ["Read", "Shell", "Grep", "MCP:search"]) {
    assert(normalizePreEdit("cursor", { ...base, tool_name: tool, tool_input: { file_path: "/repo/a.py" } }) === null, `Cursor ${tool} is not treated as an edit`);
  }

  const askC = JSON.parse(renderPreEdit("cursor", { context: "ctx", ask: "why" }));
  assert(askC.permission === "ask" && askC.agent_message === "why" && askC.user_message === "why", "Cursor output: ask, with the reason for the agent and for the user (the context follows after the edit)");
  assert(renderPreEdit("cursor", { context: "ctx" }) === null, "Cursor output: a note alone says nothing before the edit (Grok Build drops agent_message on an edit that goes ahead)");
  assert(!/"allow"/.test(renderPreEdit("cursor", { context: "c", ask: "a" })), "Cursor output never answers allow");
  assert(JSON.parse(renderPostEdit("cursor", "ctx")).additional_context === "ctx" && JSON.parse(renderPostEdit("copilot", "ctx")).additionalContext === "ctx", "after the edit, the note goes out in each agent's field");
  for (const agent of ["claude", "cursor"]) {
    assert(!/deny/.test(renderPreEdit(agent, { context: "c", ask: "a" })), `${agent} output never denies`);
    assert(renderPreEdit(agent, {}) === null, `${agent}: nothing to say, no output`);
  }
  const askK = JSON.parse(renderPreEdit("claude", { context: "ctx", ask: "why" })).hookSpecificOutput;
  assert(askK.permissionDecision === "ask" && askK.additionalContext === "ctx", "Claude Code output is unchanged");
  assert(JSON.parse(renderSessionStart("cursor", "brief")).additional_context === "brief", "Cursor session briefing uses additional_context");
  assert(sessionDir("cursor", { workspace_roots: ["/w"] }) === "/w" && sessionDir("claude", { cwd: "/c" }) === "/c", "the session directory comes from each agent's own field");
}

// GitHub Copilot (CLI and the VS Code Agents window). The payload shapes are
// the ones Copilot sent in a live VS Code Agents window session.
async function copilotCase() {
  const { normalizePreEdit, renderPreEdit, renderSessionStart, renderPostEdit, agentFrom, canAsk, contextBeforeEdit, callKey } = await import("../hooks/agents.js");
  const { parsePatch, patchEdits, isPatch } = await import("../hooks/patch.js");

  // The patch format.
  const update = "*** Begin Patch\n*** Update File: /w/src/auth.py\n@@\n def login(email: str, password: str) -> User | None:\n+    if not email:\n+        raise ValueError(\"email cannot be empty\")\n+\n     user = users.find_by_email(email)\n*** End Patch\n";
  const [u] = parsePatch(update, "/w");
  assert(u.file === "/w/src/auth.py" && u.kind === "update" && u.chunks.length === 1, "a patch's updated file is read with its path");
  assert(u.chunks[0].old === "def login(email: str, password: str) -> User | None:\n    user = users.find_by_email(email)" && u.chunks[0].new.includes("raise ValueError"), "a chunk's old text is its context and removed lines, its new text the context and added lines");
  const multi = "*** Begin Patch\n*** Add File: src/new.py\n+a = 1\n+b = 2\n*** Update File: src/x.py\n@@ def f():\n-    return 1\n+    return 2\n@@ def g():\n+    pass\n*** Delete File: src/old.py\n*** End Patch";
  const files = parsePatch(multi, "/w");
  assert(files.length === 3 && files[0].kind === "add" && files[0].content === "a = 1\nb = 2" && files[0].file === "/w/src/new.py", "an added file carries its content; relative paths resolve against the session directory");
  assert(files[1].chunks.length === 2 && files[1].chunks[1].old === "def g():" && files[1].chunks[1].new === "def g():\n    pass", "a chunk that only adds lines is placed by its @@ anchor");
  assert(files[2].kind === "delete" && files[2].content === "", "a deleted file reads as replacing it with nothing");
  const edits = patchEdits(multi, "/w");
  assert(edits[0].tool_name === "Write" && edits[1].tool_name === "MultiEdit" && edits[2].tool_name === "Write", "patched files become a Write, a MultiEdit and a Write");
  assert(parsePatch("not a patch").length === 0 && !isPatch({}) && parsePatch("*** Begin Patch\n*** End Patch").length === 0, "anything that is not a patch gives no edits, never an error");
  assert(patchEdits("*** Begin Patch\n*** Update File: /w/a.py\n*** Move to: /w/b.py\n*** End Patch", "/w")[0].tool_name === "Write", "a pure move counts as rewriting the file");

  // Copilot's own hook format: { sessionId, cwd, toolCallId, toolName, toolArgs }.
  const native = { sessionId: "s", timestamp: 1, cwd: "/w", toolCallId: "call_1", toolName: "apply_patch", toolArgs: update };
  const [e] = [].concat(normalizePreEdit("copilot", native));
  assert(e.tool_name === "Edit" && e.tool_input.file_path === "/w/src/auth.py" && e.session_id === "s" && e.cwd === "/w", "Copilot's apply_patch reads as an Edit in Claude Code's shape");
  assert([].concat(normalizePreEdit("copilot", { ...native, toolArgs: multi })).length === 3, "a patch over three files is three edits to check");
  // The Claude-compatible format Copilot sends to a repository's .claude/settings.json hooks.
  const compat = { hook_event_name: "PreToolUse", session_id: "s", cwd: "/w", tool_use_id: "call_1", tool_name: "Edit", tool_input: update };
  assert([].concat(normalizePreEdit("copilot", compat))[0].tool_input.old_string === e.tool_input.old_string, "the Claude-format input, with the patch as tool_input, reads the same");
  const viaJson = normalizePreEdit("copilot", { ...native, toolName: "edit", toolArgs: JSON.stringify({ path: "src/a.py", old_str: "x", new_str: "y" }) });
  assert(viaJson.tool_name === "Edit" && viaJson.tool_input.file_path === "/w/src/a.py" && viaJson.tool_input.new_string === "y", "edit's named fields, sent as a JSON string, read as an Edit");
  assert(normalizePreEdit("copilot", { ...native, toolName: "create", toolArgs: { path: "/w/b.py", file_text: "z" } }).tool_name === "Write", "create reads as a Write");
  for (const tool of ["view", "bash", "rg", "glob", "Read", "Grep", "web_fetch"]) {
    assert(normalizePreEdit("copilot", { ...native, toolName: tool, toolArgs: { path: "/w/src/auth.py" } }) === null, `Copilot ${tool} is not treated as an edit`);
  }
  assert(normalizePreEdit("copilot", { ...native, toolName: "github-create_issue", toolArgs: { title: "x" } }) === null, "a tool that writes no file is not an edit, whatever its name");

  // Output: Copilot's preToolUse reads only a permission decision.
  const ask = JSON.parse(renderPreEdit("copilot", { context: "ctx", ask: "why" }));
  assert(ask.permissionDecision === "ask" && ask.permissionDecisionReason === "why" && Object.keys(ask).length === 2, "Copilot output: ask with its reason, top level, nothing else");
  assert(renderPreEdit("copilot", { context: "ctx" }) === null, "Copilot output: a note is never an 'allow' (that could skip the user's own approval)");
  assert(!/deny|allow/.test(renderPreEdit("copilot", { context: "c", ask: "a" })), "Copilot output never denies or allows");
  assert(JSON.parse(renderSessionStart("copilot", "brief")).additionalContext === "brief" && JSON.parse(renderPostEdit("copilot", "note")).additionalContext === "note", "Copilot's briefing and after-edit note use additionalContext");
  assert(renderPostEdit("copilot", null) === null, "nothing held, nothing said after the edit");
  assert(!contextBeforeEdit("copilot") && !contextBeforeEdit("cursor") && contextBeforeEdit("claude") && contextBeforeEdit("codex"), "Copilot and Grok Build (Cursor) hold context until after the edit");
  assert(callKey({ conversation_id: "c", tool_use_id: "t" }) === callKey({ conversation_id: "c", tool_use_id: "t", tool_output: "ok" }), "a Grok Build tool call has the same key before and after it runs");
  assert(canAsk("copilot", {}) && !canAsk("copilot", { COPILOT_ALLOW_ALL: "true" }) && canAsk("claude", { COPILOT_ALLOW_ALL: "true" }), "with Copilot's prompts turned off, an overlap is a note, never a question nobody can answer");
  assert(["1", "YES", " on ", "y", "True"].every((v) => !canAsk("copilot", { COPILOT_ALLOW_ALL: v })), "every value Copilot reads as on turns the question into a note");
  assert(["false", "0", "no", "off", "n", ""].every((v) => canAsk("copilot", { COPILOT_ALLOW_ALL: v })), "every value Copilot reads as off keeps the question");
  assert(agentFrom({ CURSOR_VERSION: "3.32" }) === "cursor" && agentFrom({ CURSOR_VERSION: "3.32", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" }) === "claude" && agentFrom({ CURSOR_VERSION: "3.32", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s" }) === "claude", "a Claude Code hook Grok Build (formerly Cursor) starts is answered in Cursor's format; Claude Code in Cursor's terminal is still Claude Code");
  assert(agentFrom({ COPILOT_CLI: "1" }) === "copilot" && agentFrom({ COPILOT_CLI: "1", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" }) === "claude" && agentFrom({ AHEAD_AGENT: "copilot" }) === "copilot", "a hook Copilot starts is answered in Copilot's format, even from .claude/settings.json");
  assert(agentFrom({ COPILOT_CLI: "1", CLAUDECODE: "1" }) === "copilot" && agentFrom({ CURSOR_VERSION: "3.32", CLAUDECODE: "1" }) === "cursor", "CLAUDECODE alone (an IDE's terminal sets it) does not make another program's hook Claude Code's");
  assert(agentFrom({ CLAUDECODE: "1" }) === "claude" && agentFrom({}) === "claude", "with no other program's signal, the format is Claude Code's");
  assert(callKey(native) === callKey({ ...native, toolResult: { ok: true } }) && callKey(native) === callKey({ session_id: "s", tool_use_id: "call_1" }), "a tool call has the same key before and after it runs, in either format");
  assert(callKey({ sessionId: "s", toolName: "edit", toolArgs: { a: 1 } }) !== callKey({ sessionId: "s", toolName: "edit", toolArgs: { a: 2 } }), "without a call id, the key comes from the arguments");
}

function cli(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), ...args], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(TMP, "claude"), AHEAD_CURSOR_HOME: join(TMP, "cursor"), CODEX_HOME: join(TMP, "codex"), COPILOT_HOME: join(TMP, "copilot"), ...env },
  });
}

// OpenAI Codex: Claude Code's hook shape, edits as apply_patch with the patch
// in tool_input.command (learn.chatgpt.com/docs/hooks).
async function codexCase() {
  const { normalizePreEdit, renderPreEdit, renderSessionStart, canAsk, contextBeforeEdit } = await import("../hooks/agents.js");
  const patch = "*** Begin Patch\n*** Update File: src/auth.py\n@@\n def login(email):\n+    if not email:\n+        return None\n     user = find(email)\n*** End Patch\n";
  const p = { session_id: "s", turn_id: "t", cwd: "/w", hook_event_name: "PreToolUse", model: "m", permission_mode: "default", tool_name: "apply_patch", tool_use_id: "u", tool_input: { command: patch } };
  const [e] = [].concat(normalizePreEdit("codex", p));
  assert(e.tool_name === "Edit" && e.tool_input.file_path === "/w/src/auth.py" && e.tool_input.old_string === "def login(email):\n    user = find(email)" && e.session_id === "s", "Codex's apply_patch (patch in tool_input.command, relative path) reads as an Edit");
  assert(normalizePreEdit("codex", { ...p, tool_name: "Bash", tool_input: { command: "ls" } }) === null, "a Codex shell command is not an edit");
  assert(normalizePreEdit("codex", { ...p, tool_name: "Bash", tool_input: { command: patch } }) === null, "a shell command that prints a patch is not an edit either");
  assert(normalizePreEdit("codex", { ...p, tool_name: "Write", tool_input: { file_path: "/w/a.py", content: "x" } }).tool_name === "Write", "a Write-shaped input reads as a Write");
  assert(!canAsk("codex") && contextBeforeEdit("codex"), "Codex: no question (its hooks cannot ask yet), and the note goes before the edit");
  const hard = JSON.parse(renderPreEdit("codex", { context: "their diff", notice: "billing overlaps" }));
  assert(hard.hookSpecificOutput.additionalContext === "their diff" && hard.hookSpecificOutput.hookEventName === "PreToolUse" && hard.systemMessage === "billing overlaps", "Codex output: the context for the model, and the reason shown to the person");
  assert(!/permissionDecision|deny|"ask"|block/.test(JSON.stringify(hard)), "Codex output never carries a permission decision");
  assert(JSON.parse(renderPreEdit("codex", { context: "note" })).systemMessage === undefined && renderPreEdit("codex", {}) === null, "Codex: a note is for the model only; nothing to say is no output");
  assert(JSON.parse(renderSessionStart("codex", "brief")).hookSpecificOutput.additionalContext === "brief", "Codex's briefing uses hookSpecificOutput.additionalContext");
}

async function initCase() {
  // Cursor: keeps what is there, installs once however often it runs.
  mkdirSync(join(TMP, "cursor"), { recursive: true });
  const theirs = { version: 1, hooks: { stop: [{ command: "/their/stop.sh" }] } };
  writeFileSync(join(TMP, "cursor/hooks.json"), JSON.stringify(theirs));
  writeFileSync(join(TMP, "cursor/mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  cli(["init", "--agent", "cursor"]);
  const r = cli(["init", "--agent", "cursor"]);
  assert(r.status === 0, "ahead init --agent cursor succeeds");
  const hooks = JSON.parse(readFileSync(join(TMP, "cursor/hooks.json"), "utf8"));
  assert(hooks.hooks.preToolUse.length === 1 && hooks.hooks.preToolUse[0].matcher === "Write" && hooks.hooks.preToolUse[0].command.endsWith("hooks/cursor/pre-tool-use.sh"), "Cursor's preToolUse hook is installed once, for writes");
  assert(hooks.hooks.postToolUse?.length === 1 && hooks.hooks.postToolUse[0].matcher === "Write" && hooks.hooks.postToolUse[0].command.endsWith("hooks/cursor/post-tool-use.sh"), "Cursor's postToolUse hook is installed once, for writes");
  assert(hooks.hooks.sessionStart.length === 1 && hooks.hooks.stop[0].command === "/their/stop.sh", "Cursor's sessionStart hook is installed and existing hooks are kept");
  const mcp = JSON.parse(readFileSync(join(TMP, "cursor/mcp.json"), "utf8"));
  assert(mcp.mcpServers["merge-ahead"].args.includes("${workspaceFolder}") && mcp.mcpServers.other, "Cursor's MCP server is added with its workspace, others kept");
  assert(existsSync(join(TMP, "cursor/hooks.json.ahead-backup")), "the previous Cursor config is backed up");
  cli(["init", "--agent", "cursor", "--remove"]);
  assert(JSON.stringify(JSON.parse(readFileSync(join(TMP, "cursor/hooks.json"), "utf8"))) === JSON.stringify(theirs), "removing restores Cursor's hooks exactly");
  assert(!JSON.parse(readFileSync(join(TMP, "cursor/mcp.json"), "utf8")).mcpServers["merge-ahead"], "removing takes out the MCP server");

  // Codex: TOML and AGENTS.md blocks, removed cleanly.
  mkdirSync(join(TMP, "codex"), { recursive: true });
  const toml = 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n';
  writeFileSync(join(TMP, "codex/config.toml"), toml);
  cli(["init", "--agent", "codex"]);
  cli(["init", "--agent", "codex"]);
  const t = readFileSync(join(TMP, "codex/config.toml"), "utf8");
  assert((t.match(/\[mcp_servers\.merge-ahead\]/g) || []).length === 1 && t.startsWith(toml.trim()), "Codex's MCP server is added once, after the existing config");
  assert(/check_files/.test(readFileSync(join(TMP, "codex/AGENTS.md"), "utf8")), "Codex is told to check files before editing");
  cli(["init", "--agent", "codex", "--remove"]);
  assert(readFileSync(join(TMP, "codex/config.toml"), "utf8") === toml, "removing restores Codex's config exactly");
  assert(!existsSync(join(TMP, "codex/AGENTS.md")), "removing deletes an AGENTS.md that only held our block");
  assert(!existsSync(join(TMP, "codex/hooks.json")), "removing deletes a Codex hooks.json that only held ours");

  // Codex appends its own tables at the end of config.toml, after ours (seen in
  // 0.174: [tui] and the trust of each hook). They must survive a reinstall and a
  // removal, including inside a marked block from an earlier version.
  const codexOwn = '[tui]\nscreen_reader_detection_done = true\n\n[hooks.state."/h/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:ab"\n';
  const legacy = `${toml}\n# merge-ahead:begin\n[mcp_servers.merge-ahead]\ncommand = "node"\nargs = ["/old/bin/ahead.js", "mcp"]\n\n${codexOwn}# merge-ahead:end\n`;
  writeFileSync(join(TMP, "codex/config.toml"), legacy);
  cli(["init", "--agent", "codex"]);
  const re = readFileSync(join(TMP, "codex/config.toml"), "utf8");
  assert((re.match(/\[mcp_servers\.merge-ahead\]/g) || []).length === 1 && !re.includes("/old/bin") && !re.includes("merge-ahead:"), "reinstalling replaces our table and drops old markers");
  assert(re.includes(codexOwn.trim()) && re.startsWith(toml.trim()), "reinstalling keeps the tables Codex added after ours");
  writeFileSync(join(TMP, "codex/config.toml"), re + "\n[projects.\"/w\"]\ntrust_level = \"trusted\"\n");
  cli(["init", "--agent", "codex", "--remove"]);
  const gone = readFileSync(join(TMP, "codex/config.toml"), "utf8");
  assert(!gone.includes("merge-ahead") && gone.includes(codexOwn.trim()) && gone.includes('trust_level = "trusted"') && gone.startsWith(toml.trim()), "removing takes out only our table");
  const { codexConfig } = await import("../bin/setup.js");
  assert(codexConfig(legacy, "/r", { remove: true }) === `${toml}\n${codexOwn}`, "a legacy block is unwrapped, Codex's tables kept as they were");
  rmSync(join(TMP, "codex/config.toml"));
  rmSync(join(TMP, "codex/AGENTS.md"), { force: true });
  rmSync(join(TMP, "codex/hooks.json"), { force: true });

  // Codex hooks: merged into the user's own ~/.codex/hooks.json, and out again.
  const theirsCodex = { description: "mine", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check-bash.sh" }] }] } };
  writeFileSync(join(TMP, "codex/hooks.json"), JSON.stringify(theirsCodex));
  cli(["init", "--agent", "codex"]);
  const rx = cli(["init", "--agent", "codex"]);
  assert(rx.status === 0 && /\/hooks/.test(rx.stdout), "ahead init --agent codex succeeds twice, and says to trust the hooks with /hooks");
  const ch2 = JSON.parse(readFileSync(join(TMP, "codex/hooks.json"), "utf8"));
  const ours = ch2.hooks.PreToolUse.filter((g) => g.matcher === "apply_patch");
  assert(ours.length === 1 && ch2.hooks.SessionStart.length === 1 && ch2.hooks.PreToolUse.some((g) => g.matcher === "Bash") && ch2.description === "mine", "Codex's PreToolUse (apply_patch) and SessionStart hooks are added once, beside the user's own");
  assert(/hooks\/codex\/pre-tool-use\.sh' \|\| true$/.test(ours[0].hooks[0].command) && ours[0].hooks[0].timeout === 5, "each Codex hook runs our wrapper and ends in || true");
  const { codexHooks } = await import("../bin/setup.js");
  for (const g of Object.values(codexHooks({}, "/no/such/install").hooks).flat()) {
    const r = spawnSync("bash", ["-c", g.hooks[0].command], { input: "{}", encoding: "utf8" });
    assert(r.status === 0, "a Codex hook whose script is gone exits 0, never 2 (which would block the edit)");
  }
  cli(["init", "--agent", "codex", "--remove"]);
  assert(JSON.stringify(JSON.parse(readFileSync(join(TMP, "codex/hooks.json"), "utf8"))) === JSON.stringify(theirsCodex), "removing restores the user's Codex hooks exactly");

  // Copilot: our own hook file, the MCP server in mcp-config.json, a block in
  // copilot-instructions.md. Everything else in ~/.copilot is left alone.
  mkdirSync(join(TMP, "copilot/hooks"), { recursive: true });
  writeFileSync(join(TMP, "copilot/hooks/theirs.json"), JSON.stringify({ version: 1, hooks: { sessionEnd: [{ bash: "echo bye" }] } }));
  writeFileSync(join(TMP, "copilot/mcp-config.json"), JSON.stringify({ mcpServers: { other: { type: "stdio", command: "x" } } }));
  cli(["init", "--agent", "copilot"]);
  const rc = cli(["init", "--agent", "copilot"]);
  assert(rc.status === 0 && /Copilot hooks/.test(rc.stdout), "ahead init --agent copilot succeeds, run twice");
  const ch = JSON.parse(readFileSync(join(TMP, "copilot/hooks/merge-ahead.json"), "utf8"));
  assert(ch.version === 1 && ch.hooks.preToolUse.length === 1 && ch.hooks.postToolUse.length === 1 && ch.hooks.sessionStart.length === 1, "Copilot's preToolUse, postToolUse and sessionStart hooks are installed once");
  const pre = ch.hooks.preToolUse[0];
  assert(/hooks\/copilot\/pre-tool-use\.sh' \|\| true$/.test(pre.bash) && /apply_patch/.test(pre.matcher) && pre.timeoutSec === 5, "each Copilot hook runs our wrapper, for edit tools only, and ends in || true");
  assert(!/deny/.test(JSON.stringify(ch)), "the Copilot hook file never denies");
  const { copilotHooks } = await import("../bin/setup.js");
  for (const h of Object.values(copilotHooks("/no/such/install").hooks).flat()) {
    const r = spawnSync("bash", ["-c", h.bash], { input: "{}", encoding: "utf8" });
    assert(r.status === 0, `a Copilot hook whose script is gone exits 0, so Copilot does not deny the edit (${h.bash.match(/copilot\/([\w-]+)/)[1]})`);
  }
  const cm = JSON.parse(readFileSync(join(TMP, "copilot/mcp-config.json"), "utf8")).mcpServers;
  assert(cm["merge-ahead"].type === "stdio" && cm["merge-ahead"].tools[0] === "*" && cm.other, "Copilot's MCP server is added in its own format, others kept");
  assert(/check_files/.test(readFileSync(join(TMP, "copilot/copilot-instructions.md"), "utf8")), "Copilot is told to check files before editing");
  cli(["init", "--agent", "copilot", "--remove"]);
  assert(!existsSync(join(TMP, "copilot/hooks/merge-ahead.json")) && existsSync(join(TMP, "copilot/hooks/theirs.json")), "removing deletes our Copilot hook file and keeps theirs");
  assert(!JSON.parse(readFileSync(join(TMP, "copilot/mcp-config.json"), "utf8")).mcpServers["merge-ahead"] && !existsSync(join(TMP, "copilot/copilot-instructions.md")), "removing takes out the MCP server and the instructions");

  // Copilot's and Codex's wrappers exit 0 on anything: Copilot denies the edit
  // on any other exit, Codex on exit 2.
  const gateCache = join(TMP, "gate-cache");
  mkdirSync(join(gateCache, "ahead/x"), { recursive: true });
  writeFileSync(join(gateCache, "ahead/x/state.json"), "{}");
  writeFileSync(join(gateCache, "ahead/x/pending.json"), "not json");
  for (const script of ["copilot/pre-tool-use.sh", "copilot/post-tool-use.sh", "copilot/session-start.sh", "codex/pre-tool-use.sh", "codex/session-start.sh", "cursor/post-tool-use.sh"]) {
    for (const input of ["", "not json", "{\"toolName\":\"apply_patch\",\"toolArgs\":\"*** Begin Patch\\n*** Update File: /nope/a.py\\n*** End Patch\"}"]) {
      const r = spawnSync("bash", [join(ROOT, "hooks", script)], { input, encoding: "utf8", env: { ...process.env, AHEAD_CACHE_DIR: gateCache } });
      assert(r.status === 0 && r.stdout === "", `${script} exits 0 and says nothing on ${input ? JSON.stringify(input.slice(0, 12)) : "empty input"}`);
    }
  }

  // `ahead doctor` says what is missing, and exits non-zero until it is fixed.
  const empty = { CLAUDE_CONFIG_DIR: join(TMP, "doc-claude"), AHEAD_CURSOR_HOME: join(TMP, "doc-cursor"), CODEX_HOME: join(TMP, "doc-codex"), COPILOT_HOME: join(TMP, "doc-copilot") };
  const before = spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), "doctor"], { cwd: TMP, encoding: "utf8", env: { ...process.env, ...empty } });
  assert(before.status === 1 && /no agent is set up/.test(before.stdout) && /ahead init/.test(before.stdout), "ahead doctor reports that no agent is set up, and how to fix it");
  spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), "init"], { env: { ...process.env, ...empty } });
  const after = spawnSync(process.execPath, [join(ROOT, "bin/ahead.js"), "doctor"], { cwd: TMP, encoding: "utf8", env: { ...process.env, ...empty } });
  assert(after.status === 0 && /Claude Code hooks installed/.test(after.stdout) && /All set/.test(after.stdout), "after ahead init, ahead doctor is satisfied");

  const bad = cli(["init", "--agent", "vim"]);
  assert(bad.status !== 0 && /docs\/agents\.md/.test(bad.stderr), "an unknown agent points to docs/agents.md");
  const proj = cli(["init", "--agent", "cursor", "--project"]);
  assert(proj.status !== 0, "--project is refused for Cursor (its hooks point at this install)");
  const none = cli(["init", "--agent", "cursor", "--remove"], { AHEAD_CURSOR_HOME: join(TMP, "no-cursor") });
  assert(none.status === 0 && !existsSync(join(TMP, "no-cursor")), "removing from an agent that was never set up creates nothing");
}

async function bitsCase() {
  // A binary collision reads as one, without a dangling "at ".
  const { renderOverlap } = await import("../hooks/overlap.js");
  const r = renderOverlap({ file: "logo.png", hard: true, others: [{ username: "a", binary: true, hunks: [], hard: true, excerpt: null }] });
  assert(!/ at ,| at $/.test(r.reason) && /logo\.png, and this edit overlaps/.test(r.reason) && /binary file/.test(r.context), "a binary collision is described without an empty line range");

  // `ahead mcp --cwd=<dir>` as well as `--cwd <dir>`.
  const repo = join(TMP, "cwd-repo");
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  for (const form of [["--cwd=" + repo], ["--cwd", repo]]) {
    const p = spawn(process.execPath, [join(ROOT, "bin/ahead.js"), "mcp", ...form], { cwd: TMP, stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    await new Promise((res) => { const t = setInterval(() => { if (err.includes("[ahead-mcp]")) { clearInterval(t); res(); } }, 50); });
    p.kill();
    assert(/\[ahead-mcp\] main @ cwd-repo /.test(err), `ahead mcp ${form.join(" ").replace(repo, "<dir>")} uses that folder: ${err.trim().split("\n")[0]}`);
  }

  // `ahead debug on`: one valid JSON line per hook call, whatever the input
  // looks like and wherever the hook runs.
  const cache = join(TMP, "debug-cache");
  mkdirSync(join(cache, "ahead"), { recursive: true });
  writeFileSync(join(cache, "ahead", "debug"), "");
  const odd = join(TMP, 'dir "with" quotes');
  mkdirSync(odd, { recursive: true });
  const pretty = JSON.stringify({ tool_name: "Write", tool_input: { file_path: "/x/a.py", content: "a\nb" } }, null, 2);
  spawnSync("bash", [join(ROOT, "hooks/cursor/pre-tool-use.sh")], { cwd: odd, input: pretty, env: { ...process.env, AHEAD_CACHE_DIR: cache, AHEAD_TEST_SECRET: "s3cret-value" } });
  const lines = readFileSync(join(cache, "ahead", "hook-debug.jsonl"), "utf8").trim().split("\n");
  let parsed = null;
  try { parsed = JSON.parse(lines[0]); } catch {}
  assert(lines.length === 1 && parsed?.agent === "cursor" && parsed.input.tool_input.file_path === "/x/a.py" && parsed.pwd.includes('"with"'), "debug capture writes exactly one valid JSON line, even for pretty-printed input in a quoted folder");
  assert(parsed.env.includes("AHEAD_TEST_SECRET") && parsed.env.includes("AHEAD_AGENT") && !lines[0].includes("s3cret-value"), "debug capture lists environment variable names, never their values");
}

async function crossFileCase() {
  const { findUses, renderUses } = await import("../hooks/crossfile.js");
  const { renderPreEdit } = await import("../hooks/agents.js");
  const sig = { name: "login", file: "src/auth.py", kind: "signature", before: "def login(email, password):", after: "def login(token):", username: "sso", branch: "worktree-sso" };
  const state = { mode: "agents", me: "ratelimit", worktrees: { ratelimit: "/w/ratelimit", sso: "/w/sso" }, symbols: [sig] };
  const edit = (file, text) => [{ tool_input: { file_path: file } }, text];
  assert(findUses(state, ...edit("/w/ratelimit/src/api.py", "user = login(email, password)")).length === 1, "a call in another file to a function another agent re-signed is found");
  assert(findUses(state, ...edit("/w/ratelimit/src/auth.py", "user = login(email, password)")).length === 0, "the same file is left to the overlap guard");
  assert(findUses(state, ...edit("/w/sso/src/api.py", "user = login(token)")).length === 0, "an agent is never warned about its own change");
  assert(findUses({ ...state, mode: "team" }, ...edit("/w/ratelimit/src/api.py", "login(x)")).length === 0, "team mode keeps its own contract guard");
  assert(findUses(state, ...edit("/w/ratelimit/src/api.py", "login_attempts += 1")).length === 0, "a longer identifier is not a use");
  const text = renderUses([sig]);
  assert(/def login\(email, password\)/.test(text) && /def login\(token\)/.test(text) && /sso/.test(text), "the note shows the signature before and after, and who changed it");
  for (const agent of ["claude", "cursor"]) {
    assert(!/"ask"|permissionDecision|deny/.test(renderPreEdit(agent, { context: text })), `${agent}: a cross-file use is a note, never a question`);
  }
}

async function driftCase() {
  const { findDrift, renderDrift } = await import("../hooks/drift.js");
  const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
  const state = { mode: "agents", me: "rate", worktrees: { rate: "/w/rate" }, files: [],
    drift: [{ file: "src/fresh.py", level: "untouched", hunks: [{ start: 1, end: 1, oldStart: 1, oldCount: 1, newCount: 1 }], commits: 1 },
            { file: "logo.png", level: "untouched", hunks: [], binary: true, commits: 1 }] };
  const first = findDrift(state, { tool_name: "Edit", tool_input: { file_path: "/w/rate/src/fresh.py", old_string: "l1" } }, { read: () => lines });
  assert(first?.hard === true && /main branch changed src\/fresh\.py/.test(renderDrift(first).reason), "the FIRST edit to a file that changed on main is caught, before this branch has touched it");
  const binary = findDrift(state, { tool_name: "Write", tool_input: { file_path: "/w/rate/logo.png", content: "x" } }, { read: () => "\u0089PNG old" });
  assert(binary?.hard === true, "replacing a binary file that changed on main asks");
  const same = findDrift(state, { tool_name: "Write", tool_input: { file_path: "/w/rate/src/fresh.py", content: lines } }, { read: () => lines });
  assert(same && !same.hard, "writing a file back unchanged changes no lines, so it never asks");

  process.env.AHEAD_CACHE_DIR = join(TMP, "cache-drift");
  const { project } = await import("../connector/mirror.js");
  const snap = { repoId: "r", mode: "agents", drift: [], devs: [
    { username: "rate", worktree: "/w/rate", changes: [], upstream: { commits: 1, changes: [
      { file: "src/auth.py", hunks: [{ start: 7, end: 7 }], patch: "@@ -7 +7 @@\n-def login(email, password):\n+def login(token):" }] } },
  ] };
  const p = project(snap, { me: "rate" });
  assert(p.drift.some((d) => d.file === "src/auth.py" && d.level === "untouched"), "the hook data lists every file that moved on main, not only ones this branch changed");
  assert(p.symbols.some((s) => s.name === "login" && s.landed), "the hook data lists definitions that changed on main since this branch started");
  const { agentsBriefing } = await import("../hooks/session-start.js");
  const brief = agentsBriefing({ mode: "agents", me: "rate", worktrees: {}, files: [], symbols: p.symbols }, null);
  assert(/login/.test(brief || "") && /changed on the main branch/.test(brief), "the session briefing names a function changed on main even when no other agent is working");
}

async function mirrorCase() {
  process.env.AHEAD_CACHE_DIR = join(TMP, "cache");
  const { write, read, mirrorDir } = await import("../connector/mirror.js");
  write("/tmp/ahead-agents-mirror", { repoId: "r", mode: "agents", devs: [] }, { me: "a" });
  assert(read("/tmp/ahead-agents-mirror") !== null, "a mirror kept by a live process is read");
  assert(readFileSync(join(mirrorDir("/tmp/ahead-agents-mirror"), "root"), "utf8").trim() === "/tmp/ahead-agents-mirror", "a mirror records its worktree, for hooks run elsewhere");
  // A connector that was killed (SIGKILL) cannot clear its mirror.
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => dead.once("exit", r));
  const file = join(mirrorDir("/tmp/ahead-agents-mirror"), "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...state, pid: dead.pid }));
  assert(read("/tmp/ahead-agents-mirror") === null, "a mirror left by a dead connector is ignored");
  const { clear } = await import("../connector/mirror.js");
  clear("/tmp/ahead-agents-mirror");
  assert(!existsSync(join(mirrorDir("/tmp/ahead-agents-mirror"), "root")) && !existsSync(file), "clearing a mirror removes its state and its worktree path");
}

async function evaluateCase() {
  const { evaluateEdit } = await import("../hooks/evaluate.js");
  const lines = ["l1", "l2", "l3", "l4", "def login(u):", "  a", "  b", "  c", "l9", "l10", "l11", "def logout(u):", "  x"].join("\n");
  const read = () => lines;
  const state = {
    mode: "agents", me: "search", worktrees: { search: "/w/search", billing: "/w/billing" },
    files: [{ username: "billing", branch: "worktree-billing", file: "src/auth.py", hunks: [{ start: 5, end: 8, oldStart: 5, oldCount: 4, newCount: 4 }], excerpt: "@@ -5 +5 @@\n-def login(u):\n+def login(u, *, strict=False):" }],
    drift: [{ file: "src/auth.py", level: "untouched", hunks: [{ start: 5, end: 5, oldStart: 5, oldCount: 1, newCount: 1 }], commits: 2 }],
    symbols: [{ name: "charge", file: "src/pay.py", kind: "signature", before: "def charge(amount):", after: "def charge(amount, currency):", username: "billing", branch: "worktree-billing" }],
  };
  const edit = (file, old, now = "z") => ({ session_id: "s", tool_name: "Edit", tool_input: { file_path: file, old_string: old, new_string: now } });
  const seen = [];
  const run = (...a) => { const v = evaluateEdit(...a); seen.push(v.action); return v; };

  assert(run(null, edit("/w/search/src/auth.py", "l1"), { read }).action === "none", "no mirror state means no verdict to give");
  const hard = run(state, edit("/w/search/src/auth.py", "def login(u):"), { read });
  assert(hard.action === "ask" && hard.findings.map((f) => f.kind).join() === "overlap,drift", "an edit on another agent's lines that also changed on main asks, with both findings in order");
  assert(hard.findings[0].severity === "hard" && hard.findings[0].with.join() === "billing" && hard.findings[0].file === "src/auth.py", "a finding names its file and who else is involved");
  assert(hard.findings[1].severity === "hard" && hard.findings[1].question && /"billing"/.test(hard.messages.user) && !/main branch/.test(hard.messages.user), "the first question wins: the other agent before the main branch, though both ask");
  assert(hard.messages.agent.includes("strict=False") && hard.messages.agent.includes("main branch"), "the agent's note carries every finding");
  const warn = run(state, edit("/w/search/src/auth.py", "def login(u):"), { guard: "warn", read });
  assert(warn.action === "note" && warn.messages.user === null && warn.findings.length === 2, "guard warn keeps the findings and drops the question");
  assert(run(state, edit("/w/search/src/auth.py", "def login(u):"), { guard: "off", read }).action === "none", "guard off turns off the checks between worktrees");
  assert(run(state, edit("/w/search/src/auth.py", "def login(u):"), { guard: "WARN", read }).action === "note", "the guard mode is read in any case, as AHEAD_GUARD is");
  assert(run(state, edit("/w/search/src/auth.py", "def login(u):"), { guard: "deny", read }).action === "ask", "an unknown guard mode is treated as ask");
  assert(run(state, null, { read }).action === "none", "no edit means no verdict to give");
  const soft = run(state, edit("/w/search/src/auth.py", "def logout(u):"), { read });
  assert(soft.action === "note" && soft.messages.user === null && soft.findings.length === 2 && soft.findings.every((f) => f.severity === "soft" && !f.question), "different lines are a note, never a question");
  const onlyMain = run({ ...state, files: [] }, edit("/w/search/src/auth.py", "def login(u):"), { read });
  assert(onlyMain.action === "ask" && onlyMain.findings.map((f) => f.kind).join() === "drift" && /main branch/.test(onlyMain.messages.user), "with no other agent in the file, the main branch's question is the one asked");
  const uses = run(state, edit("/w/search/src/api.py", "x", "charge(10)"), { read });
  assert(uses.action === "note" && uses.findings[0].kind === "crossfile" && uses.findings[0].with.join() === "billing", "a use of code another agent is changing is a crossfile note");
  const notebook = run(state, { session_id: "s", tool_name: "NotebookEdit", tool_input: { notebook_path: "/w/search/nb.ipynb", new_source: "charge(10)" } }, { read });
  assert(notebook.findings[0]?.kind === "crossfile" && notebook.findings[0].file === "/w/search/nb.ipynb", "a notebook edit's finding names the notebook, not an empty path");

  const contract = { symbol: "Session.user", kind: "removed", file: "src/session.py", breaking: true, branch: "alice/sso", username: "alice", durability: "pushed" };
  const team = { ...state, contracts: [contract] };
  const both = run(team, edit("/w/search/src/auth.py", "def login(u):", "return Session.user"), { read });
  assert(both.findings.map((f) => f.kind).join() === "contract,overlap,drift" && both.findings[0].with.join() === "alice" && both.findings[0].severity === "soft" && !both.findings[0].question, "a contract in flight comes first, as a note");
  const off = run(team, edit("/w/search/src/auth.py", "def login(u):", "return Session.user"), { guard: "off", read });
  assert(off.action === "note" && off.findings.map((f) => f.kind).join() === "contract", "guard off keeps the contract check, which is not about worktrees");
  assert(seen.every((a) => ["none", "note", "ask"].includes(a)), "a verdict is only ever none, note or ask");
}

async function main() {
  try {
    await adapterCase();
    await copilotCase();
    await codexCase();
    await initCase();
    await bitsCase();
    await crossFileCase();
    await driftCase();
    await evaluateCase();
    await mirrorCase();
    console.log(`\n✓ agents: ${passed} checks passed`);
    rmSync(TMP, { recursive: true, force: true });
    process.exit(0);
  } catch (e) {
    if (!(e instanceof CheckFailed)) console.error(e.stack || e.message);
    rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
  }
}

main();
