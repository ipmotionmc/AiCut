const CEILING = 0.95;
const RELEASE_SEC = 0.05;

/**
 * Peak limiter for the final mix: stacked tracks can sum past full scale.
 * Gain drops at once and recovers over ~50ms. State carries across calls
 * so consecutive chunks join without a step.
 */
export function createLimiter(
  sampleRate: number,
): (channels: Float32Array[]) => void {
  const release = 1 - Math.exp(-1 / (RELEASE_SEC * sampleRate));
  let gain = 1;
  return (channels) => {
    const length = channels[0]?.length ?? 0;
    for (let i = 0; i < length; i++) {
      let peak = 0;
      for (const ch of channels) peak = Math.max(peak, Math.abs(ch[i]!));
      gain += (1 - gain) * release;
      if (peak * gain > CEILING) gain = CEILING / peak;
      for (const ch of channels) ch[i] = ch[i]! * gain;
    }
  };
}
