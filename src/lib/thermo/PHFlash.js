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
export function flashPH({ Htarget, z, P, Tseed, components, trayIndex, log }) {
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
    const { K } = eosK(P, T0, z, comps, trayIndex);
    const rr = rrAndCompositions(z, K);
    if (log)
      log(
        `[PH OUT] tray=${trayIndex ?? "?"} T=${T0.toFixed(2)} V=${rr.V.toFixed(
          3
        )} (bad-target)`
      );
    return { T: T0, V: rr.V, x: rr.x, y: rr.y, status: "bad-target" };
  }

  function resid(T) {
    const { K } = eosK(P, T, z, comps, trayIndex);
    const Keff = forceTwoPhaseK(z, K);
    const rr = rrAndCompositions(z, Keff);
    const Hv = hVap(rr.y, T, comps);
    const Hl = hLiq(rr.x, T, comps);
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
    Tlo = clamp(Tlo - span, Tmin, Tmax);
    Thi = clamp(Thi + span, Tmin, Tmax);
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
    const best = [
      [T0, r0],
      [T1, r1],
      [Tn, rn],
    ].sort((a, b) => Math.abs(a[1].dH) - Math.abs(b[1].dH))[0];
    const [Tb, rb] = best;
    if (log)
      log(
        `[PH OUT] tray=${trayIndex ?? "?"} T=${Tb.toFixed(2)} V=${rb.V.toFixed(
          3
        )} (no-bracket)`
      );
    return { T: Tb, V: rb.V, x: rb.x, y: rb.y, status: "no-bracket" };
  }

  // Bisection on the bracket
  let Tmid = T0,
    rmid = rlo;
  for (let it = 0; it < 50; it++) {
    Tmid = 0.5 * (Tlo + Thi);
    rmid = resid(Tmid);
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
      `[PH OUT] tray=${trayIndex ?? "?"} T=${Tmid.toFixed(
        2
      )} V=${rmid.V.toFixed(3)}`
    );
  return { T: Tmid, V: rmid.V, x: rmid.x, y: rmid.y, status: "ok" };
}

export default flashPH;
