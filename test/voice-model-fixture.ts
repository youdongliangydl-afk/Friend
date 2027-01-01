import type { VoiceIntent, VoiceInterpretation, VoiceInterpreter } from '../src/pi/voice-intent';

/** Offline service tests only. The test chooses a model tool call independently
 * of transcript contents. Inspect inputs separately to check the real context. */
export function voiceFixture(...sequence: (VoiceIntent|undefined)[]) {
  const inputs:VoiceInterpretation[]=[];
  const interpret:VoiceInterpreter=async input=>{
    inputs.push(input);
    return sequence.length?sequence.shift():{kind:'task',route:'agent'};
  };
  return {interpret,inputs,push:(...items:(VoiceIntent|undefined)[])=>sequence.push(...items)};
}
