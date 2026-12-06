// Stateful 8 kHz -> 48 kHz polyphase interpolator (factor 6).
//
// This is the part that matters for audio quality. Naive approaches
// (sample repeat, linear interpolation, dropping samples) leave spectral
// images or alias energy that sounds harsh and "digital". Here the signal is
// zero-stuffed by 6 and low-passed with a Kaiser-windowed sinc, implemented
// as a polyphase filter so only useful multiplies are done. The filter keeps
// its history between 20 ms frames, so there are no seams at frame edges.

const L = 6; // interpolation factor (8k -> 48k)

function besselI0(x) {
  let sum = 1, term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

function designFilter(tapsPerPhase, cutoffHz, beta) {
  const N = tapsPerPhase * L;
  const fs = 48000;
  const fc = cutoffHz / fs; // cycles per sample at 48k
  const h = new Float64Array(N);
  const mid = (N - 1) / 2;
  const i0b = besselI0(beta);
  for (let n = 0; n < N; n++) {
    const t = n - mid;
    const sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
    const r = (2 * n) / (N - 1) - 1;
    const win = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    h[n] = sinc * win * L; // *L restores amplitude lost to zero-stuffing
  }
  return h;
}

export class Upsampler8to48 {
  /**
   * @param {{tapsPerPhase?: number, cutoffHz?: number, beta?: number}} [opts]
   */
  constructor({ tapsPerPhase = 32, cutoffHz = 3950, beta = 8 } = {}) {
    this.M = tapsPerPhase;
    const h = designFilter(tapsPerPhase, cutoffHz, beta);
    // phases[p][m] = h[p + m*L]
    this.phases = [];
    for (let p = 0; p < L; p++) {
      const ph = new Float32Array(this.M);
      for (let m = 0; m < this.M; m++) ph[m] = h[p + m * L];
      this.phases.push(ph);
    }
    this.hist = new Float32Array(this.M - 1); // previous input samples (oldest first)
  }

  reset() {
    this.hist.fill(0);
  }

  /**
   * @param {Int16Array|Float32Array} input  n samples @ 8 kHz
   * @returns {Float32Array} 6n samples @ 48 kHz, scale +-32768
   */
  process(input) {
    const n = input.length;
    const M = this.M;
    const ext = new Float32Array(M - 1 + n);
    ext.set(this.hist, 0);
    for (let i = 0; i < n; i++) ext[M - 1 + i] = input[i];

    const out = new Float32Array(n * L);
    for (let i = 0; i < n; i++) {
      const base = M - 1 + i; // index of x[i] in ext
      for (let p = 0; p < L; p++) {
        const ph = this.phases[p];
        let acc = 0;
        for (let m = 0; m < M; m++) acc += ph[m] * ext[base - m];
        out[i * L + p] = acc;
      }
    }
    this.hist.set(ext.subarray(n, n + M - 1));
    return out;
  }
}
