export const REPO: string;
export interface IssueOptions { labelPrefix: string; baseLabel: string; titlePrefix: string; clearChecks: number }
export interface Condition { kind: string; firing: boolean | null; title: string; details: Record<string, unknown>; runbook: string }
export interface KindState { issue: number | null; firingSince: number | null; clearChecks: number; hash: string | null; updatedAt: number; lastLookup: number; labelsMade: boolean }
export type Gh = (args: string[], input?: string) => string;
export function realGh(repo?: string): Gh;
export function detailsHash(details: unknown): string;
export function emptyKindState(): KindState;
export function renderBody(options: IssueOptions, condition: Condition, state: KindState, now: number): string;
export function syncIssue(gh: Gh, options: IssueOptions, condition: Condition, previous: Partial<KindState> | undefined, now: number): { state: KindState; action: string; log: string[] };
