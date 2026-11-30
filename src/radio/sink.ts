import type { OpusMixer } from "../voice/mixer.js";
import type { RadioSink } from "./controller.js";

export const RADIO_SOURCE_ID = "radio";

export function makeRadioSink(served: () => string | null, toDiscord: OpusMixer, toZellous: OpusMixer): RadioSink {
  return {
    served,
    push: (pcm) => {
      toDiscord.pushPcm(RADIO_SOURCE_ID, pcm, true);
      toZellous.pushPcm(RADIO_SOURCE_ID, pcm, true);
    },
    drop: () => {
      toDiscord.drop(RADIO_SOURCE_ID);
      toZellous.drop(RADIO_SOURCE_ID);
    }
  };
}
