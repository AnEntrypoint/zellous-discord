import { createHash } from "node:crypto";

export const FOLLOW_RECORD = "data/pin-follow.json";
export function packageDigest(files) {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) hash.update(name + "\0" + files.get(name) + "\0");
  return hash.digest("hex");
}
