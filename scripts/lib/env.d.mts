export function scratchRoot(): string;
export function tolerate<T>(operation: () => T): T | null;
export function isProbe(pid: number): boolean;
export function serviceLines(): string[];
export function servicePids(): number[];
