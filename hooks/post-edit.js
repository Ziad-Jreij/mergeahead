// Merge Ahead — after an edit, for agents that can only pass context to the
// model then (postToolUse in GitHub Copilot and Grok Build; see hooks/pending.js).
//
// Only reached when hooks/post-edit.sh found a held note somewhere. Hands over
// the note held for this exact tool call, if any. Says nothing otherwise, and
// exits 0 on every path.

import { agentFrom, callKey, renderPostEdit } from "./agents.js";
import { take } from "./pending.js";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const raw = await readStdin();
  if (!raw) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  const out = renderPostEdit(agentFrom(), take(callKey(payload)));
  if (out) process.stdout.write(out);
}

main().catch(() => {});
