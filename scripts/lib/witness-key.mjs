import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";

export const WITNESS_STORE = "/config/.gm/browser-identity/github.com_anentrypoint_zellous-discord/.gm/browser-lease/session/profile/Default/Local Storage/leveldb";

export function witnessSecret(pubkey, store = process.env.ZDB_WITNESS_STORE || WITNESS_STORE) {
  const tried = new Set();
  for (const name of readdirSync(store).filter(function(file) { return /\.(log|ldb)$/.test(file); })) {
    const text = readFileSync(join(store, name)).toString("latin1");
    const hex = text.match(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g) ?? [];
    const coded = text.match(/nsec1[02-9ac-hj-np-z]{58}/g) ?? [];
    for (const candidate of hex.concat(coded)) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      try {
        const secret = candidate.startsWith("nsec1") ? nip19.decode(candidate).data : Uint8Array.from(Buffer.from(candidate, "hex"));
        if (getPublicKey(secret) === pubkey) return secret;
      } catch {
        continue;
      }
    }
  }
  return null;
}
