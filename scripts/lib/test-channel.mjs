import { existsSync, readFileSync } from "node:fs";

export function testChannelId(env = process.env, file = ".env") {
  const line = existsSync(file) ? readFileSync(file, "utf8").split("\n").find(function(item) { return item.startsWith("ZDB_TEST_CHANNEL_ID="); }) : null;
  const value = String(env.ZDB_TEST_CHANNEL_ID || (line ? line.slice("ZDB_TEST_CHANNEL_ID=".length) : "")).trim();
  if (!/^[0-9]{17,20}$/.test(value)) throw new Error("set ZDB_TEST_CHANNEL_ID in .env to the text channel the live checks may post in");
  return value;
}
