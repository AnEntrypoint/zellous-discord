export const OFFER_START_MS = 1000;
export const OFFER_ANSWER_MS = 10000;

interface RestartingPeer {
  pc?: { signalingState?: string } | null;
}

export interface RestartingVoice {
  _restart?(peer: RestartingPeer, ...rest: unknown[]): unknown;
}

export function oneRestartAtATime(voice: RestartingVoice, now: () => number = Date.now): void {
  const restart = voice._restart?.bind(voice);
  if (!restart) return;
  const started = new WeakMap<object, number>();
  voice._restart = (peer, ...rest) => {
    const pc = peer.pc;
    if (!pc) return restart(peer, ...rest);
    const at = started.get(pc);
    const age = at === undefined ? Infinity : now() - at;
    if (age < OFFER_START_MS || (age < OFFER_ANSWER_MS && pc.signalingState === "have-local-offer")) return undefined;
    started.set(pc, now());
    return restart(peer, ...rest);
  };
}
