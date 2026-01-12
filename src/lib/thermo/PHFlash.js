// src/lib/thermo/PHFlash.js
// PH flash that *uses your EOSK + Flash utilities*, with robust bracketing & fallbacks.

import { hVap, hLiq } from "./Enthalpy";
import { eosK } from "./EOSK";
import { rachfordRice, phaseCompositions, forceTwoPhaseK } from "./Flash";

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

// Helper that runs RR + compositions safely
function rrAndCompositions(z, K) {
  let rrVal;
  try {
    rrVal = rachfordRice(z, K);
  } catch {
    rrVal = undefined;
  }

  let V = 0.5;
  if (typeof rrVal === "number" && isFinite(rrVal)) {
    V = clamp(rrVal, 0, 1);
  } else if (rrVal && typeof rrVal === "object") {
    V = clamp(rrVal.beta ?? rrVal.V ?? rrVal.v ?? 0.5, 0, 1);
  }


  // If RR collapses to an endpoint (all K>1 or all K<1), treat as single-phase.
  // Skipping phaseCompositions avoids numerical issues when V is exactly 0 or 1.
  if (V <= 1e-10) {
    const x = z.slice();
    const sx = x.reduce((a, b) => a + b, 0) || 1;
    const xn = x.map((v) => v / sx);
    return { V: 0, x: xn, y: xn, singlePhase: true, phase: "L" };
  }
  if (V >= 1 - 1e-10) {
    const y = z.slice();
    const sy = y.reduce((a, b) => a + b, 0) || 1;
    const yn = y.map((v) => v / sy);
    return { V: 1, x: yn, y: yn, singlePhase: true, phase: "V" };
  }

  let x, y;
  try {
    const res = phaseCompositions(z, K, V);
    if (Array.isArray(res)) [x, y] = res;
    else if (res && Array.isArray(res.x) && Array.isArray(res.y))
      ({ x, y } = res);
    else throw new Error("phaseCompositions returned unexpected shape");
  } catch {
    x = z.slice();
    y = z.slice();
  }

  // normalize
  const sx = x.reduce((a, b) => a + b, 0) || 1;
  const sy = y.reduce((a, b) => a + b, 0) || 1;
  x = x.map((v) => v / sx);
  y = y.map((v) => v / sy);

  return { V, x, y };
}

/**
 * PH flash: find T such that H(z,P,T) matches Htarget.
 * Signature kept compatible with the simulator:
 *   flashPH({ Htarget, z, P, Tseed, components, trayIndex, log })
 * Returns { T, V, x, y, status }.
 */
export function flashPH({
  Htarget,
  z,
  P,
  Tseed,
  components,
  trayIndex,
  trays,
  crudeHint,
  kij,
  log,
  forceTwoPhase = false,
  murphreeEtaV = null,
}) {
  const comps = components ?? [];
  const Tmin = 180,
    Tmax = 1200;
  const T0 = clamp(Tseed ?? 660, Tmin, Tmax);

  if (log)
    log(
      `[PH ENTER] tray=${trayIndex ?? "?"} Tseed=${T0.toFixed(
        3
      )} Htarget=${Htarget}`
    );

  // Handle absurd / corrupted targets gracefully
  if (!Number.isFinite(Htarget) || Math.abs(Htarget) > 1e6) {
    const ek0 = eosK(P, T0, z, comps, trayIndex, trays, crudeHint, kij, false, murphreeEtaV);
    const rr = (ek0 && ek0.singlePhase)
      ? { V: ek0.phase === "V" ? 1 : 0, x: z.slice(), y: z.slice() }
      : rrAndCompositions(z, ek0.K);
    if (log)
      log(
        `[PH OUT] tray=${trayIndex ?? "?"} T=${T0.toFixed(2)} V=${rr.V.toFixed(
          3
        )} (bad-target)`
      );
    return { T: T0, V: rr.V, x: rr.x, y: rr.y, status: "bad-target" };
  }

  function resid(T) {
    const ek = eosK(P, T, z, comps, trayIndex, trays, crudeHint, kij, false, murphreeEtaV);
    if (ek && ek.singlePhase) {
      const phase = (ek && typeof ek.phase === "string") ? ek.phase : ((ek && Number.isFinite(ek.Z) && ek.Z > 0.3) ? "V" : "L");
      const V = phase === "V" ? 1 : 0;
      const x = z.slice();
      const y = z.slice();
      const H = (V === 1)
        ? hVap(y, T, comps, P)
        : hLiq(x, T, comps, P);
      return { dH: H - Htarget, V, x, y, singlePhase: true, phase };
    }
    const K = ek.K;

    // By default, respect the EOS phase behavior (V may be 0 or 1).
    // Forcing K to straddle 1.0 can create non-physical V fractions and destabilize column convergence.
    let Kuse = K;
    if (forceTwoPhase) Kuse = forceTwoPhaseK(z, K);

    let rr = rrAndCompositions(z, Kuse);
    // Last-resort fallback if something went numerically wrong
    if (!isFinite(rr.V) || !Array.isArray(rr.x) || !Array.isArray(rr.y)) {
      Kuse = forceTwoPhaseK(z, K);
      rr = rrAndCompositions(z, Kuse);
    }

    // If RR indicated a single-phase endpoint, compute enthalpy directly and
    // avoid treating it as a two-phase mixture.
    if (rr && rr.singlePhase) {
      const phase = rr.phase || (rr.V === 1 ? "V" : "L");
      const Vsp = phase === "V" ? 1 : 0;
      const xsp = rr.x || z.slice();
      const ysp = rr.y || z.slice();
      const Hsp = (Vsp === 1) ? hVap(ysp, T, comps, P) : hLiq(xsp, T, comps, P);
      return { dH: Hsp - Htarget, V: Vsp, x: xsp, y: ysp, singlePhase: true, phase };
    }

    const Hv = hVap(rr.y, T, comps, P);
    const Hl = hLiq(rr.x, T, comps, P);
    const H = rr.V * Hv + (1 - rr.V) * Hl;
    return { dH: H - Htarget, ...rr };
  }

  // Initial bracket around seed
  let Tlo = clamp(T0 - 40, Tmin, Tmax);
  let Thi = clamp(T0 + 40, Tmin, Tmax);
  let rlo = resid(Tlo),
    rhi = resid(Thi);
  if (log) {
    log(
      `[PH BRACKET] tray=${trayIndex ?? "?"} ` +
        `Tlo=${Tlo.toFixed(1)} Thi=${Thi.toFixed(1)} ` +
        `dHlo=${rlo.dH.toExponential(2)} dHhi=${rhi.dH.toExponential(2)} ` +
        `signs=[${Math.sign(rlo.dH)},${Math.sign(rhi.dH)}]`
    );
  }

  // Expand bracket if needed
  let expand = 0;
  while (rlo.dH * rhi.dH > 0 && expand < 10) {
    const span = Thi - Tlo || 10;
    Tlo = clamp(Tlo - 0.5 * span, Tmin, Tmax);
    Thi = clamp(Thi + 1.5 * span, Tmin, Tmax);
    rlo = resid(Tlo);
    rhi = resid(Thi);
    expand++;
    if (log) {
      log(
        `[PH BRACKET] tray=${trayIndex ?? "?"} ` +
          `Tlo=${Tlo.toFixed(1)} Thi=${Thi.toFixed(1)} ` +
          `dHlo=${rlo.dH.toExponential(2)} dHhi=${rhi.dH.toExponential(2)} ` +
          `signs=[${Math.sign(rlo.dH)},${Math.sign(rhi.dH)}]`
      );
    }
  }

  // If still no sign change, do a safe Newton-ish step and pick the best
  if (rlo.dH * rhi.dH > 0) {
    const T1 = clamp(T0 + 5, Tmin, Tmax);
    const r0 = resid(T0),
      r1 = resid(T1);
    const dHdT = (r1.dH - r0.dH) / (T1 - T0) || 1e-6;
    const Tn = clamp(T0 - r0.dH / dHdT, Tmin, Tmax);
    const rn = resid(Tn);
    const candidates = [
  // Penalize returning exactly the seed (T0) to avoid "temperature attractor" collapse.
  [T0, r0, 1.0],
  [T1, r1, 0.5],
  [Tn, rn, 0.5],
];
const best = candidates
  .map(([T, r, penalty]) => [T, r, Math.abs(r.dH) * penalty])
  .sort((a, b) => a[2] - b[2])[0];
const [Tb, rb] = best;
    if (log)
      log(
        `[PH OUT] tray=${trayIndex ?? "?"} T=${Tb.toFixed(2)} V=${rb.V.toFixed(
          3
        )} (no-bracket)`
      );
    return { T: Tb, V: rb.V, x: rb.x, y: rb.y, status: "no-bracket-soft" };
  }

  // Bisection on the bracket
  let Tmid = T0,
    rmid = rlo;
  for (let it = 0; it < 50; it++) {
    Tmid = 0.5 * (Tlo + Thi);
    rmid = resid(Tmid);
// Nudge off "enthalpy shelf" cases where dH is tiny but V is pinned at 0/1,
// which can otherwise cause flat temperature profiles in liquid-dominated trays.
if (Math.abs(rmid.dH) < 1e-6 && (rmid.V < 1e-4 || rmid.V > 1 - 1e-4)) {
  const Ttry = clamp(Tmid + 2.0, Tmin, Tmax);
  if (Ttry !== Tmid) {
    Tmid = Ttry;
    rmid = resid(Tmid);
  }
}

    if (Math.abs(rmid.dH) < 1e-6 || Math.abs(Thi - Tlo) < 1e-6) break;
    if (rlo.dH * rmid.dH <= 0) {
      Thi = Tmid;
      rhi = rmid;
    } else {
      Tlo = Tmid;
      rlo = rmid;
    }
  }

  if (log)
    log(
      `[PH OUT] tray=${trayIndex ?? "?"} T=${Tmid.toFixed(2)} V=${rmid.V.toFixed(3)}${rmid.singlePhase ? " (singlePhase:" + (rmid.phase || (rmid.V===1?"V":"L")) + ")" : ""}`
    );
  return { T: Tmid, V: rmid.V, x: rmid.x, y: rmid.y, status: "ok", singlePhase: !!rmid.singlePhase, phase: rmid.phase };
}

export default flashPH;
