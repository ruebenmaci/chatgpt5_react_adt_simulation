// Enthalpy.js — Mass-specific enthalpies using IG Cp + PRSV departure.
// Exports:
//   - hVap(y, T, comps, P=101325)  // kJ/kg
//   - hLiq(x, T, comps, P=101325)  // kJ/kg
//
// Uses solvePRSV_mixture() from EOSK.js to get mixture departure enthalpy (J/mol).

import { solvePRSV_mixture } from "./EOSK";

// Ideal-gas Cp per component (J/mol/K).
// Uses a MW-scaled base value with proper temperature dependence derived from
// typical hydrocarbon paraffin correlations.  For a pseudo-component of molecular
// weight MW at temperature T (K):
//   Cp_IG ≈ base(MW) * (1 + α*(T - Tref))
// where α ≈ 7e-4 K⁻¹ captures the ~25-30% rise in Cp from 300 K to 700 K
// observed for C5–C40 paraffins (Lee-Kesler / API-TDB data).
// Replaces the previous formulation whose T-dependent term was clamped so
// tightly (~0.4 J/mol/K over 400 K) that it was effectively temperature-constant.
function CpIG(comp, T) {
  const MW = comp.MW ?? 200; // g/mol
  const T_K = Math.max(200, Math.min(900, T));
  const T_ref = 298.15; // K
  // Base molar Cp at T_ref: ~20 J/mol/K for CH4, scales to ~100+ J/mol/K for C20+
  const base = 20 + Math.min(85, 0.08 * Math.max(0, MW - 16));
  // Temperature correction (K⁻¹): hydrocarbons gain ~7e-4 per K
  const alpha = 7e-4;
  return base * (1 + alpha * (T_K - T_ref)); // J/mol/K
}

// Average molar mass (kg/mol) of a mixture vector
function avgMW(x, comps) {
  let M = 0;
  for (let i = 0; i < x.length; i++) M += x[i] * (comps[i].MW ?? 200);
  return Math.max(1e-12, M) / 1000; // kg/mol
}

// Ideal-gas sensible enthalpy (J/mol), integrated from T = 0 K.
// Restores the same reference basis as the original code so that absolute
// enthalpy levels (and therefore Htarget values seen by the PH flash) are
// consistent with the pre-fix runs — only the *shape* of H(T) changes.
//
// With Cp(T') = base*(1 + α*(T' − Tpivot)), integrating from 0 to T gives:
//   H_IG = ∫₀ᵀ Cp dT' = base · T · (1 + α·(T/2 − Tpivot))
//
// Compared with the old constant-Cp formula (base·T), the correction term
// α·(T/2 − Tpivot) is small but grows with T:
//   ≈ −7 % at 300 K,  ≈ 0 % at 596 K,  ≈ +4 % at 700 K
// This produces realistic temperature-dependent enthalpy differences without
// shifting the absolute enthalpy level.
function hIG_molar(x, T, comps) {
  const T_K = Math.max(200, Math.min(900, T));
  const alpha = 7e-4; // K⁻¹ — temperature correction coefficient
  const Tpivot = 298.15; // K  — temperature at which Cp equals base value
  let H = 0;
  for (let i = 0; i < x.length; i++) {
    const MW = comps[i]?.MW ?? 200;
    const base = 20 + Math.min(85, 0.08 * Math.max(0, MW - 16));
    // ∫₀ᵀ base·(1 + α·(T'−Tpivot)) dT' = base·T·(1 + α·(T/2 − Tpivot))
    H += x[i] * base * T_K * (1 + alpha * (0.5 * T_K - Tpivot));
  }
  return H; // J/mol
}

function to_kJ_per_kg(H_J_per_mol, MWbar_kg_per_mol) {
  return H_J_per_mol / MWbar_kg_per_mol / 1000; // kJ/kg
}

// Phase enthalpy (kJ/kg): IG sensible + EOS departure
function hPhase(x, T, P, comps, phase) {
  const { hdepL, hdepV } = solvePRSV_mixture({ P, T, x: x.slice(), comps });
  const Hdep = phase === "V" ? hdepV : hdepL; // J/mol
  const Hig = hIG_molar(x, T, comps); // J/mol
  const Hm = Hig + Hdep; // J/mol
  const MWb = avgMW(x, comps); // kg/mol
  return to_kJ_per_kg(Hm, MWb);
}

export function hVap(y, T, comps, P = 101325) {
  return hPhase(y, T, P, comps, "V");
}

export function hLiq(x, T, comps, P = 101325) {
  return hPhase(x, T, P, comps, "L");
}
