export interface WitnessEntry {
  name: string;
  args: string[];
  command: string;
  commandArgs: string[];
  windows: string[];
  live?: boolean;
  browserEvidence?: boolean;
  id: string;
}

export const manifest: WitnessEntry[];
export function windowEntries(part: string): WitnessEntry[];
export function entriesNamed(name: string): WitnessEntry[];
