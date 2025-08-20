// EOSK.js — EOS-based K-values with per-tray EOS selection.
import { solvePR } from "./eos/PR";
import { solvePRSV } from "./eos/PRSV";

const R = 8.314462618;

// ---------- EOS choice per tray (kept for compatibility) ----------
export function getEOSForTray(trayIndex, trays, crudeHint = "default") {
  // simple heuristic: top → SRK, middle → PR, bottom → PRSV
  const a = trayIndex / Math.max(1, trays - 1);
  if (a > 0.66) return "SRK"; // light ends near the top
  if (a > 0.33) return "PR"; // mid column
  return "PRSV"; // heavy ends near the bottom
}

// ---------- Internal: call the right solver and normalize outputs ----------
function solveByEOS(eos, { P, T, x, comps, kij }) {
  // We keep a common shape { ZL, ZV, phiL, phiV, hdepL, hdepV, ... }
  if (eos === "PRSV") return solvePRSV({ P, T, x, comps, kij });
  if (eos === "PR") return solvePR({ P, T, x, comps, kij });
  // 'SRK' (or anything else) → use PR as a stable default
  return solvePR({ P, T, x, comps, kij });
}

// ---------- Public: φ–φ K-values ----------
let LOG_EOSK = false; // <— new global switch

export function setEosKLogging(on) {
  LOG_EOSK = !!on;
} // optional helper

export function eosK(
  P,
  T,
  z,
  comps,
  trayIndex = 0,
  trays = 32,
  crudeHint,
  kij = null,
  log = false
) {
  const eos = getEOSForTray(trayIndex, trays, crudeHint);

  const { ZL, ZV, phiL, phiV } = solveByEOS(eos, {
    P,
    T,
    x: z.slice(),
    comps,
    kij,
  });

  // was: ALWAYS LOG; now: only if asked
  if (log || LOG_EOSK) {
    console.log(
      `[EOSK] tray=${trayIndex} eos=${eos} ZL=${
        (ZL ?? NaN).toFixed?.(4) ?? ZL
      } ` + `ZV=${(ZV ?? NaN).toFixed?.(4) ?? ZV}`
    );
  }

  const K = phiL.map((pl, i) => {
    const kv = pl / Math.max(1e-16, phiV[i]);
    return Math.max(
      1e-6,
      Math.min(1e6, Number.isFinite(kv) && kv > 0 ? kv : 1.0)
    );
  });

  if ((log || LOG_EOSK) && Array.isArray(K) && K.length) {
    let kmin = Infinity,
      kmax = -Infinity;
    for (const k of K)
      if (Number.isFinite(k)) {
        if (k < kmin) kmin = k;
        if (k > kmax) kmax = k;
      }
    console.log(
      `[EOSK] tray=${trayIndex} Kmin=${
        Number.isFinite(kmin) ? kmin.toExponential(2) : "?"
      } ` + `Kmax=${Number.isFinite(kmax) ? kmax.toExponential(2) : "?"}`
    );
  }

  return { K, Z_liq: ZL, Z_vap: ZV, eos };
}

// ---------- Public: mixture packages for enthalpy modules ----------
export function solvePRSV_mixture({ P, T, x, comps, kij = null }) {
  return solvePRSV({ P, T, x, comps, kij });
}

export function solvePR_mixture({ P, T, x, comps, kij = null }) {
  return solvePR({ P, T, x, comps, kij });
}
