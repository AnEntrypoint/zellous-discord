import type { OpusMixer } from "../voice/mixer.js";
import { applyGain, type RadioSink } from "./controller.js";

export const RADIO_SOURCE_ID = "radio";

export function makeRadioSink(served: () => string | null, toDiscord: OpusMixer, toZellous: OpusMixer, gain: () => number = () => 1): RadioSink {
  return {
    served,
    push: (pcm) => {
      const scaled = applyGain(pcm, gain());
      toDiscord.pushPcm(RADIO_SOURCE_ID, scaled, true);
      toZellous.pushPcm(RADIO_SOURCE_ID, scaled, true);
    },
    drop: () => {
      toDiscord.drop(RADIO_SOURCE_ID);
      toZellous.drop(RADIO_SOURCE_ID);
    }
  };
}
