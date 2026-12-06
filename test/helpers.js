// Measure a pure tone: returns {amp, snrDb} by least-squares sine fit (free phase).
export function toneStats(x, fs, hz, skip = 0, end = x.length) {
  let sc = 0, ss = 0, n = 0, pw = 0;
  const w = (2 * Math.PI * hz) / fs;
  for (let i = skip; i < end; i++) { sc += x[i] * Math.cos(w * i); ss += x[i] * Math.sin(w * i); pw += x[i] * x[i]; n++; }
  const a = (2 * sc) / n, b = (2 * ss) / n;
  const amp = Math.hypot(a, b);
  const sigPow = (amp * amp) / 2, totPow = pw / n;
  const noisePow = Math.max(totPow - sigPow, 1e-9);
  return { amp, snrDb: 10 * Math.log10(sigPow / noisePow) };
}
export const tone = (hz, secs, fs, level = 0.5) =>
  Int16Array.from({ length: Math.round(secs * fs) }, (_, i) => Math.round(level * 32767 * Math.sin((2 * Math.PI * hz * i) / fs)));
