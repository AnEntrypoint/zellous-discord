import type { Config } from "./config.js";
import { SharedBudget } from "./shared-budget.js";

export async function acquireRelayBudget(config: Config, events: number): Promise<number> {
  return await new SharedBudget(undefined, config.relayIpBudgetPerMinute).acquire(events);
}
