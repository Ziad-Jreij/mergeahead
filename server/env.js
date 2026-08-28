// Minimal .env loader — no dependency, no build step.
//
// This exists because `.env.example` told operators to "copy to .env" and
// nothing ever read the file. Following the README got you the offline path
// with no explanation, which combined badly with errors being swallowed.
//
// Imported for side effect, and it must be the FIRST import in server/index.js:
// ES module bodies run in import order, and conflicts.js / advisor.js read
// process.env when they load.
//
// Real environment variables always win over the file, so
// `AHEAD_TOKEN=x npm run server` still overrides.

import { readFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadEnv(file = join(root, ".env")) {
  if (!existsSync(file)) return { loaded: false, file, keys: [] };

  const keys = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const eq = line.indexOf("=");
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    if (!key) continue;

    let value = line.slice(eq + 1).trim();
    // Strip one layer of matching quotes, so both KEY=v and KEY="v" work.
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
      keys.push(key);
    }
  }
  return { loaded: true, file, keys };
}

export const result = loadEnv();
