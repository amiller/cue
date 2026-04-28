import { existsSync, readFileSync } from "node:fs";
import { loadConfig, startServer } from "../index.js";

loadEnvFile(".env");

const configPath = firstCliValue(process.argv.slice(2)) ?? "cue.config.ts";
const config = await loadConfig(configPath);
const server = await startServer(config);

console.log(`cue server listening at ${server.url()}`);
console.log(`config: ${configPath}`);

const shutdown = async (): Promise<void> => {
  await server.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;

  const contents = readFileSync(path, "utf8");
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = parseEnvValue(rawValue ?? "");
  }
}

function parseEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function firstCliValue(args: string[]): string | undefined {
  const values = args.filter((arg) => arg !== "--");
  return values[0];
}
