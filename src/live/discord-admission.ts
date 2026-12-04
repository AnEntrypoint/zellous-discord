import { finalizeEvent, getPublicKey, type Event } from "nostr-tools/pure";
import { policy, type PolicyStoreLike } from "wireweave";
import { dtag } from "../nostr.js";

export interface DiscordAdmissionPorts {
  serverId: string;
  store: Pick<PolicyStoreLike, "decide" | "state" | "events" | "ingest">;
  signer(): Uint8Array | null;
  publish(event: Event): Promise<boolean>;
  log(level: "info" | "warn", message: string, detail: Record<string, unknown>): void;
}

export class DiscordAdmission {
  private readonly inflight = new Map<string, Promise<boolean>>();
  admitted = 0;
  failed = 0;

  constructor(private readonly ports: DiscordAdmissionPorts) {}

  needed(pubkey: string): boolean {
    const state = this.ports.store.state(this.ports.serverId);
    return Boolean(state.rules.screening) && !state.admitted.has(pubkey);
  }

  admit(pubkey: string): Promise<boolean> {
    if (!this.needed(pubkey)) return Promise.resolve(true);
    let pending = this.inflight.get(pubkey);
    if (!pending) {
      pending = this.write(pubkey).finally(() => { this.inflight.delete(pubkey); });
      this.inflight.set(pubkey, pending);
    }
    return pending;
  }

  private refusedByStaff(pubkey: string): boolean {
    const d = dtag("admit", this.ports.serverId, pubkey);
    return (this.ports.store.events(this.ports.serverId) as Event[]).some((event) => {
      if (event.tags.find((tag) => tag[0] === "d")?.[1] !== d) return false;
      try { return (JSON.parse(event.content) as { admitted?: unknown }).admitted === false; } catch { return false; }
    });
  }

  private async write(pubkey: string): Promise<boolean> {
    const author = pubkey.slice(0, 8);
    if (this.refusedByStaff(pubkey)) return false;
    const key = this.ports.signer();
    if (!key || !(["bridge-admit", "admit"].some((permission) => this.ports.store.decide(this.ports.serverId, getPublicKey(key), permission).allow))) {
      this.failed += 1;
      this.ports.log("warn", "discord author cannot be admitted, no bridge key may admit", { author });
      return false;
    }
    const server = this.ports.serverId;
    const event = finalizeEvent({ kind: policy.POLICY_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["d", dtag("admit", server, pubkey)], ["t", "zellous-invite:" + server], ["s", server], ["t", policy.admissionTag(server)]], content: JSON.stringify({ admitted: true }) }, key);
    if (!await this.ports.publish(event)) {
      this.failed += 1;
      this.ports.log("warn", "discord author admission reached no relay", { author });
      return false;
    }
    this.ports.store.ingest(server, event);
    this.admitted += 1;
    this.ports.log("info", "discord author admitted past join screening", { author });
    return true;
  }
}
