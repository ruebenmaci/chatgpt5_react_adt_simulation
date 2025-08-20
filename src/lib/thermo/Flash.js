// Minimal Wilson-K + robust RR for per-tray φ

export function rachfordRice(z, K) {
  // Safe bisection between 0 and 1
  const f = (V) => {
    let s = 0;
    for (let i = 0; i < z.length; i++) {
      const denom = 1 + V * (K[i] - 1);
      if (Math.abs(denom) < 1e-12) return NaN;
      s += (z[i] * (K[i] - 1)) / denom;
    }
    return s;
  };
  let f0 = f(0),
    f1 = f(1);
  if (!isFinite(f0) || !isFinite(f1)) return 0;
  if (f0 > 0 && f1 > 0) return 1; // all K>1 → vapor
  if (f0 < 0 && f1 < 0) return 0; // all K<1 → liquid
  let lo = 0,
    hi = 1;
  for (let it = 0; it < 120; it++) {
    const mid = 0.5 * (lo + hi);
    const fm = f(mid);
    if (!isFinite(fm)) return 0;
    if (Math.abs(fm) < 1e-10) return mid;
    if (fm * f0 < 0) {
      hi = mid;
      f1 = fm;
    } else {
      lo = mid;
      f0 = fm;
    }
  }
  return 0.5 * (lo + hi);
}

export function phaseCompositions(z, K, V) {
  const eps = 1e-12;
  const x = z.map((zi, i) => {
    const d = 1 + V * (K[i] - 1);
    return Math.abs(d) > eps ? zi / d : 0;
  });
  const y = x.map((xi, i) => K[i] * xi);
  if (!Array.isArray(x)) throw new Error("phaseCompositions(x) got non-array");
  const sx = x.reduce((a, b) => a + b, 0) || 1;
  if (!Array.isArray(y)) throw new Error("phaseCompositions(y) got non-array");
  const sy = y.reduce((a, b) => a + b, 0) || 1;
  return [x.map((v) => v / sx), y.map((v) => v / sy)];
}

export function forceTwoPhaseK(z, K) {
  if (!Array.isArray(z)) throw new Error("forceTwoPhaseK(z) got non-array");
  const sum = z.reduce((a, b) => a + b, 0) || 1;
  const Zi = z.map((zi) => zi / sum);
  let lnKg = 0;
  for (let i = 0; i < K.length; i++)
    lnKg += Zi[i] * Math.log(Math.max(1e-12, Math.min(1e12, K[i])));
  const g = Math.exp(lnKg);
  let Kc = K.map((k) => k / Math.max(1e-12, g));
  if (Kc.every((k) => k >= 1) || Kc.every((k) => k <= 1)) {
    const N = Kc.length,
      mid = (N - 1) / 2,
      beta = 0.12;
    for (let i = 0; i < N; i++) {
      const tilt = Math.exp((beta * (i - mid)) / Math.max(1, mid));
      Kc[i] = Kc[i] * tilt;
    }
    let lnKg2 = 0;
    for (let i = 0; i < N; i++)
      lnKg2 += Zi[i] * Math.log(Math.max(1e-12, Kc[i]));
    const g2 = Math.exp(lnKg2);
    Kc = Kc.map((k) => k / Math.max(1e-12, g2));
  }
  return Kc.map((k) => Math.min(Math.max(k, 1e-3), 1e3));
}
