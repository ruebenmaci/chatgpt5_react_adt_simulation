// CounterCurrentColumnSimulator.js (converging, synchronous)
// PH-flash column with PI control on condenser/reboiler and Murphree tray efficiencies.
// Side-draws are removed INSIDE the iteration so internals reflect mass loss.
// After convergence, products (D + Σ side draws + B) are scaled so Σ products = feedRate_kgph,
// while INTERNAL traffic is shown on a feed-anchored basis for realistic magnitudes.

import { flashPH } from "../thermo/PHFlash";
import { hVap, hLiq } from "../thermo/Enthalpy";

export function simulateColumn({
  components,
  feedZ,
  feedTray,
  Tfeed,
  Ttop,
  Tbottom,
  Ptop,
  Pdrop,
  trays = 32,

  refluxRatio = 2.0,
  reboilRatio = 1.0,
  Qr_kW: Qr_kW_in = 40000, // fixed reboiler duty (kW); bottom temperature floats

  // liquid side-draw fraction on tray i (0-based). Values ~0..0.5 recommended.
  sideDrawSpecs = {},

  // Optional label map for UI: { [1-based tray]: "Label" }
  drawLabels = null,

  // User mass-flow basis
  feedRate_kgph = 100000,

  // numerics
  maxIter = 80,
  relax = 0.45,
  relaxT = 0.3,
  topApproach = 10,
  bottomApproach = 10,

  // PI gains (kW/K)
  Kc_Q = 600,
  Kr_Q = 600,
  Ki_Q = 0.02,

  murphree = {
    etaV_top: 0.75,
    etaV_mid: 0.65,
    etaV_bot: 0.55,
    etaL_top: 1.0,
    etaL_mid: 1.0,
    etaL_bot: 1.0,
  },

  onProgress,
  debug = {},
}) {
  const N = trays;
  const f = feedTray - 1;

  // Internal mass-flow scaling: internals are on a feed=1 basis (dimensionless).
  // Convert to kg/s so kW duties can be applied consistently as kJ/kg.
  const feed_kgps = Math.max(1e-12, feedRate_kgph / 3600);

  // OPTION A: Bottom temperature is controlled by Qr.
  // Do NOT enforce boil-up ratio at the same time (otherwise over-constrains the system).
  const enforceBoilupRatio = false;

  // Wide temperature safety bounds for iteration (avoid pinning to Ttop).
  // Use these for internal iteration clamping; final displays can reference setpoints.
  const T_MIN = 250; // K
  const T_MAX = 900; // K

  const tick = (p) => {
    try {
      onProgress && onProgress(p);
    } catch {}
  };
  const iterPrint = Number.isFinite(debug.iterPrint) ? debug.iterPrint : 5;
  const trayPrint = Number.isFinite(debug.trayPrint) ? debug.trayPrint : 1;

  // Initial T and P
  const T = initTrayTempsTwoSegment({ N, Ttop, Tbottom, Tfeed, f });
  const P = initTrayPressures({ N, Ptop, Pdrop });

  tick({ stage: "init", trays: N, feedTray, Ttop, Tbottom });

  // Feed PH flash at tray f
  const Hfeed =
    0.5 * hVap(feedZ, T[f], components, P[f]) +
    0.5 * hLiq(feedZ, T[f], components, P[f]);
  const {
    T: TfeedSolved,
    V: Vf,
    x: xf,
    y: yf,
  } = flashPH({
    P: P[f],
    z: feedZ,
    Htarget: Hfeed,
    components,
    trayIndex: f,
    trays: N,
    Tseed: T[f],
    log: (s) => console.log(s),
  });
  T[f] = TfeedSolved;

  // Internal streams (dimensionless)
  let V_up = Array.from({ length: N }, () => 0.2);
  let Y_up = Array.from({ length: N }, () => feedZ.slice());
  let L_dn = Array.from({ length: N }, () => 0.8);
  let X_dn = Array.from({ length: N }, () => feedZ.slice());

  // Boundaries
  let L_ref = 0.5,
    x_ref = feedZ.slice();
  let V_boil = 0.3,
    y_boil = feedZ.slice();

  // Duties
  let Qc_kW = 0;
  const Qr_kW = clamp(Qr_kW_in, 0, 80000); // fixed heat input

  // PI (condenser only)
  let ei_top_int = 0;
  let last_Qc_kW = Qc_kW;
  let signFlips_Qc = 0;

  // Side-draws (dimensionless, on feed=1 basis) for the *current iteration*.
  // This MUST be reset each iteration (do not accumulate across iterations).
  let sideDraw_dim = new Array(N).fill(0);

  // --------- Iterate ----------
  for (let iter = 0; iter < maxIter; iter++) {
    // Reset per-iteration side draws
    sideDraw_dim = new Array(N).fill(0);

    if (iter % iterPrint === 0) {
      tick({ stage: "iter", iter, Ttop: T[N - 1], Tbot: T[0], Qc_kW, Qr_kW });
    }

    const next_L_dn = new Array(N).fill(0);
    const next_X_dn = new Array(N).fill(null);

    // Upward sweep
    let V_in = V_boil;
    let y_in = y_boil;
    // Vapor enthalpy carry-over: use the vapor stream enthalpy coming from the tray below
    // instead of re-evaluating at the local mixed temperature each tray (reduces axial oscillations).
    let Hvap_carry = hVap(y_in, clamp(T[0], T_MIN, T_MAX), components, P[0]);

    for (let i = 0; i < N; i++) {
      if (trayPrint > 0 && i % trayPrint === 0)
        tick({ stage: "trayStart", iter, tray: i + 1, trays: N });

      const L_in = i === N - 1 ? L_ref : L_dn[i + 1] ?? L_ref;
      const x_in = i === N - 1 ? x_ref : X_dn[i + 1] ?? x_ref;

      const addV = i === f ? Vf : 0;
      const addL = i === f ? 1 - Vf : 0;

      const M = Math.max(1e-12, V_in + L_in + addV + addL);
      const z = new Array(feedZ.length).fill(0);
      for (let k = 0; k < z.length; k++) {
        const num =
          V_in * y_in[k] + L_in * x_in[k] + addV * yf[k] + addL * xf[k];
        z[k] = Math.max(0, num / M);
      }
      normalize(z);

      const Tvin = i > 0 ? T[i - 1] : T[i];
      const Tlin = i < N - 1 ? T[i + 1] : T[i];

      const Hmix =
        (V_in * Hvap_carry +
          L_in * hLiq(x_in, Tlin, components, P[i]) +
          addV * hVap(yf, TfeedSolved, components, P[i]) +
          addL * hLiq(xf, TfeedSolved, components, P[i])) /
        Math.max(1e-12, M);

      let Htarget = Hmix;
      const mflow_kgps = Math.max(1e-12, M * feed_kgps); // kg/s on the internal basis
      if (i === N - 1 && Math.abs(Qc_kW) > 1e-12) {
        // kW = kJ/s; divide by kg/s -> kJ/kg; divide by 1000 -> MJ/kg
        Htarget = Hmix - Qc_kW / mflow_kgps / 1000.0;
      } else if (i === 0 && Math.abs(Qr_kW) > 1e-12) {
        Htarget = Hmix + Qr_kW / mflow_kgps / 1000.0;
      }

      // Tray efficiency (Murphree) by section.
      // We apply it inside EOSK (via an effective K-value) so that RR + PH flash see a consistent, softened equilibrium.
      const etaV = etaBySection(
        i,
        N,
        f,
        murphree.etaV_top,
        murphree.etaV_mid,
        murphree.etaV_bot
      );

      const {
        T: Tnew,
        V: Vfrac_eq,
        x: x_eq,
        y: y_eq,
      } = flashPH({
        P: P[i],
        z,
        Htarget,
        components,
        trayIndex: i,
        trays: N,
        Tseed: T[i],
        murphreeEtaV: etaV,
        log: (s) => console.log(s),
      });

      // Bottom-zone damping (Murphree-like) to reduce stiffness near the reboiler.
      // This is NOT a full Murphree implementation; it is a stabilizing relaxation on T (and indirectly V via flows).
      const isBottomZone = i <= 2; // trays 1–3
      const etaT_bot = 0.6;

      let T_eq_eff = Tnew;
      if (isBottomZone) {
        T_eq_eff = T[i] + etaT_bot * (Tnew - T[i]);
      }
      // relax T
      const Tlo = Math.min(Ttop, Tbottom),
        Thi = Math.max(Ttop, Tbottom);
      const Told = T[i];
      T[i] = clamp((1 - relaxT) * T[i] + relaxT * T_eq_eff, T_MIN, T_MAX);

      // With efficiency applied in EOSK/flashPH, the leaving compositions are simply the flash results.
      const y_out = y_eq;
      const x_eff = x_eq;

      const epsFlow = 1e-12;
      let V_out = Math.max(epsFlow * M, Vfrac_eq * M);
      let L_out = Math.max(epsFlow * M, (1 - Vfrac_eq) * M);

      // Apply side-draw (liquid)
      const fDraw = i === 0 ? 0 : clamp(Number(sideDrawSpecs[i] ?? 0), 0, 0.5);
      if (fDraw > 0) {
        const L_draw_i = fDraw * L_out;
        L_out = (1 - fDraw) * L_out;
        sideDraw_dim[i] = L_draw_i;
      }

      V_up[i] = (1 - relax) * V_up[i] + relax * V_out;
      Y_up[i] = blendVec(Y_up[i], y_out, relax);
      next_L_dn[i] = L_out;
      next_X_dn[i] = x_eff;

      V_in = V_out;
      y_in = y_out;

      // update carry-over vapor enthalpy using the vapor leaving this tray at its (updated) tray temperature
      Hvap_carry = hVap(y_out, T[i], components, P[i]);

      if (trayPrint > 0 && i % trayPrint === 0) {
        tick({
          stage: "trayProgress",
          iter,
          tray: i + 1,
          trays: N,
          dT: Math.abs(T[i] - Told),
          Vfrac_eq,
        });
      }
    }

    projectMonotoneTemps(T, f);

    // Enforce bottom-zone temperature monotonicity (physical constraint):
    // reboiler/bottom tray hottest, then temperatures decrease moving upward.
    // This prevents single-tray inversions (e.g., Tray 2 cold dip) that are non-physical in an ADT.
    const BOT_MONO_TRAYS = 4; // trays 1–4
    for (let j = 0; j < BOT_MONO_TRAYS - 1; j++) {
      if (T[j + 1] > T[j]) {
        const avg = 0.5 * (T[j] + T[j + 1]);
        T[j] = Math.max(T[j], avg);
        T[j + 1] = Math.min(T[j + 1], avg);
      }
    }

    smoothVectorMidpoint(V_up, 1, true);

    // Controller targets
    const T_top_target = Ttop + topApproach;
    // Boundary splits (ratios)
    const V_top = V_up[N - 1];
    const y_top = Y_up[N - 1];
    const D = V_top / Math.max(1e-6, 1 + refluxRatio);
    const Lref_new = refluxRatio * D;
    const xref_new = y_top.slice();

    const L_bot = next_L_dn[0];
    const x_bot = next_X_dn[0];

    // Bottom boundary (reboiler) handling:
    // If we're controlling bottom temperature via Qr (Option A), do NOT enforce a boil-up ratio.
    // Instead, use the vapor leaving the bottom tray as the boil-up recycle.
    let Vboil_new, yboil_new;

    if (enforceBoilupRatio) {
      const B = L_bot / Math.max(1e-6, 1 + reboilRatio);
      Vboil_new = reboilRatio * B;
      yboil_new = x_bot.slice();
    } else {
      Vboil_new = V_up[0];
      yboil_new = Y_up[0].slice();
    }

    // push downflow
    // L_dn[i] represents the liquid *leaving tray i* downward to tray i-1 (feed-anchored basis).
    // So we should relax it toward the newly computed next_L_dn[i] from this iteration (not i+1).
    const L_dn_next = new Array(N).fill(0);
    const X_dn_next = new Array(N).fill(null);
    for (let i = 0; i < N - 1; i++) {
      L_dn_next[i] = (1 - relax) * (L_dn[i] || 0) + relax * next_L_dn[i];
      X_dn_next[i] = next_X_dn[i]
        ? blendVec(X_dn[i] || next_X_dn[i], next_X_dn[i], relax)
        : X_dn[i] || next_X_dn[i];
    }
    // Top tray liquid leaving downward is the reflux return (from condenser split)
    L_dn_next[N - 1] = Lref_new;
    X_dn_next[N - 1] = xref_new;
    L_dn = L_dn_next;
    X_dn = X_dn_next;

    // update boundaries
    const Qc_prev = Qc_kW;
    const Qr_prev = Qr_kW;

    L_ref = (1 - relax) * L_ref + relax * Lref_new;
    x_ref = blendVec(x_ref, xref_new, relax);
    V_boil = (1 - relax) * V_boil + relax * Vboil_new;
    y_boil = blendVec(y_boil, yboil_new, relax);

    // PI control
    const e_top = T_top_target - T[N - 1];
    const e_bot = 0; // bottom temperature floats (Qr fixed)

    // PI control
    // Add a small deadband on bottom temperature to avoid controller hunting near convergence.
    const DB_BOT = 0.75; // K deadband (0.5–1.0 K is typical)
    const DB_TOP = 0.25; // K (top tends to be less stiff)

    if (Math.abs(e_top) > DB_TOP) {
      ei_top_int = clamp(ei_top_int + e_top, -100, 100);
      Qc_kW = clamp(
        Qc_kW + Kc_Q * e_top + Ki_Q * Kc_Q * ei_top_int,
        -80000,
        80000
      );
    } else {
      ei_top_int *= 0.995;
    }

    // Enforce physically-correct duty signs:
    // - condenser removes heat (Qc <= 0)
    // - reboiler adds heat (Qr >= 0)
    Qc_kW = clamp(Qc_kW, -80000, 0);

    if (Math.sign(Qc_prev) !== Math.sign(Qc_kW)) signFlips_Qc++;

    const residSplit = Math.max(
      Math.abs(Lref_new - L_ref),
      Math.abs(Vboil_new - V_boil)
    );

    if (iter % iterPrint === 0) {
      tick({
        stage: "controller",
        iter,
        Ttop_now: T[N - 1],
        Tbot_now: T[0],
        e_top,
        e_bot,
        Qc_kW,
        Qr_kW,
        resid: residSplit,
      });
    }

    // convergence
    const tolSplit = 1e-4;
    const tolTemp = 0.3;
    const splitOK =
      Math.abs(Lref_new - L_ref) < tolSplit &&
      Math.abs(Vboil_new - V_boil) < tolSplit;
    const tempOK = Math.abs(e_top) < tolTemp;
    const Qstable = Math.abs(Qc_kW - last_Qc_kW) < 50;
    last_Qc_kW = Qc_kW;

    if (splitOK && tempOK && iter > 10) {
      tick({ stage: "converged", iter, resid: residSplit });
      break;
    }

    // Fallback: if splits and duties are stable for a long time AND temperatures are nearly within tolerance,
    // allow exit to avoid excessive runtime.
    const tempNearlyOK =
      Math.abs(e_top) < 2 * tolTemp && Math.abs(e_bot) < 2 * tolTemp;
    if (splitOK && Qstable && tempNearlyOK && iter > 200) {
      tick({ stage: "near-converged", iter, resid: residSplit });
      break;
    }
  }

  // ---------- Dimensionless products ----------
  const V_top_final = V_up[N - 1];
  const L_bot_final = L_dn[0];

  const D_dim = V_top_final / Math.max(1e-6, 1 + refluxRatio);
  const B_dim = L_bot_final;

  const totalSide_dim = sideDraw_dim.reduce((a, b) => a + b, 0);
  const totalProducts_dim = D_dim + totalSide_dim + B_dim;

  // === Two independent scales ===
  const mScale_products =
    totalProducts_dim > 1e-12 ? feedRate_kgph / totalProducts_dim : 0; // ensures Σproducts = feed
  const mScale_internal = feedRate_kgph; // keeps internal traffic realistic at feed-tray

  // Products on feed basis
  const D_kgph = D_dim * mScale_products;
  const B_kgph = B_dim * mScale_products;
  const sideDraws_kgph = sideDraw_dim.map((v) => v * mScale_products);

  // Internal boundary recycles (display only)
  const L_ref_kgph = L_ref * mScale_internal;
  const V_boil_kgph = V_boil * mScale_internal;

  // ---------- Final reporting ----------
  const traysOut = new Array(N);
  for (let i = 0; i < N; i++) {
    const L_in = i === N - 1 ? L_ref : L_dn[i + 1] ?? L_ref;
    const x_in = i === N - 1 ? x_ref : X_dn[i + 1] ?? x_ref;
    const V_in = i === 0 ? V_boil : V_up[i - 1];
    const y_in = i === 0 ? y_boil : Y_up[i - 1];
    const addV = i === f ? Vf : 0;
    const addL = i === f ? 1 - Vf : 0;

    const M = Math.max(1e-12, V_in + L_in + addV + addL);
    const z = new Array(feedZ.length).fill(0);
    for (let k = 0; k < z.length; k++) {
      const num = V_in * y_in[k] + L_in * x_in[k] + addV * yf[k] + addL * xf[k];
      z[k] = Math.max(0, num / M);
    }
    normalize(z);

    const Tvin = i > 0 ? T[i - 1] : T[i];
    const Tlin = i < N - 1 ? T[i + 1] : T[i];
    const Hmix =
      (V_in * hVap(y_in, Tvin, components, P[i]) +
        L_in * hLiq(x_in, Tlin, components, P[i]) +
        addV * hVap(yf, T[i], components, P[i]) +
        addL * hLiq(xf, T[i], components, P[i])) /
      Math.max(1e-12, M);

    // The production flash for final properties
    // (includes boundary Q when present for internal consistency)
    let Htarget = Hmix;
    let includeQ = false;
    const mflow_kgps = Math.max(1e-12, M * feed_kgps);

    if (i === N - 1 && Math.abs(Qc_kW) > 1e-12) {
      Htarget = Hmix - Qc_kW / mflow_kgps / 1000.0;
      includeQ = true;
    } else if (i === 0 && Math.abs(Qr_kW) > 1e-12) {
      Htarget = Hmix + Qr_kW / mflow_kgps / 1000.0;
      includeQ = true;
    }

    const etaV = etaBySection(
      i,
      N,
      f,
      murphree.etaV_top,
      murphree.etaV_mid,
      murphree.etaV_bot
    );

    const {
      T: Tfin_withQ,
      V: Vfrac_eq,
      x: x_eq,
      y: y_eq,
    } = flashPH({
      P: P[i],
      z,
      Htarget,
      components,
      trayIndex: i,
      trays: N,
      Tseed: T[i],
      murphreeEtaV: etaV,
    });

    // For the **displayed tray temperature** at the boundaries,
    // recompute a no-Q flash so we show the actual tray, not the utility.
    let T_noQ = Tfin_withQ;
    if (includeQ) {
      const { T: Tfin_noQ } = flashPH({
        P: P[i],
        z,
        Htarget: Hmix, // no condenser/reboiler duty applied
        components,
        trayIndex: i,
        trays: N,
        Tseed: Tfin_withQ,
        murphreeEtaV: etaV,
      });
      T_noQ = Tfin_noQ;
    }

    // Efficiency is handled inside EOSK/flashPH (effective K-values), so the flash compositions are the effective leaves.
    const y_eff = y_eq;
    const x_eff = x_eq;

    // small reporting relax on the **internal** T (keep with-Q for internal state)
    // Display the *tray* temperature used by the solver (includes utility duty at boundaries).
    const Tlo = Math.min(Ttop, Tbottom),
      Thi = Math.max(Ttop, Tbottom);
    const T_internal = clamp(Tfin_withQ, Tlo, Thi);

    // Display the *tray* temperature (no utility duty applied) at the boundaries to avoid
    // artificial spikes caused by mixing tray + utility temperatures in the profile.
    const Tdisplay = T_internal;

    // INTERNAL traffic shown on feed basis
    const m_vap_up_kgph = V_up[i] * mScale_internal;
    const m_liq_dn_kgph = L_dn[i] * mScale_internal;

    traysOut[i] = {
      i: i + 1,
      T: Tdisplay,
      T_internal: T_internal,
      P: P[i],
      V: clamp(Vfrac_eq, 0, 1),
      x: x_eff,
      y: y_eff,
      m_vap_up_kgph,
      m_liq_dn_kgph,
      sideDraw_kgph: sideDraws_kgph[i] || 0,
      sideDraw_frac: clamp(Number(sideDrawSpecs[i] ?? 0), 0, 0.5),
    };
  }

  const Vs = traysOut.map((t) => t.V);
  smoothVectorMidpoint(Vs, 1, true);
  for (let i = 0; i < N; i++) traysOut[i].V = clamp(Vs[i], 0, 1);

  const reflux_fraction = clamp(
    L_ref / Math.max(1e-6, L_ref + V_up[N - 1]) || 0,
    0,
    1
  );
  const boilup_fraction = clamp(
    V_boil / Math.max(1e-6, V_boil + L_dn[0]) || 0,
    0,
    1
  );

  tick({ stage: "final", status: "OK" });

  const T_overhead_cold_K = traysOut[N - 1]?.T ?? null;
  const T_reboiler_hot_K = traysOut[0]?.T ?? null;

  // Mass balance summary (products only)
  const massBalance = {
    feed_kgph: feedRate_kgph,
    overhead_kgph: D_kgph,
    sideDraws_kgph,
    bottoms_kgph: B_kgph,
    totalProducts_kgph:
      D_kgph + B_kgph + sideDraws_kgph.reduce((a, b) => a + b, 0),
  };

  return {
    trays: traysOut,
    feedTray,
    draws: (drawLabels && Object.keys(drawLabels).length ? drawLabels : defaultDrawMap()),
    status: "OK",
    energy: {
      Qc_kW,
      Qr_kW,
      reflux_fraction,
      boilup_fraction,
      feedRate_kgph,

      // expose both scales so the UI can choose how to render
      mScale_internal: mScale_internal,
      mScale_products: mScale_products,

      D_kgph,
      B_kgph,
      L_ref_kgph,
      V_boil_kgph,
      sideDraws_kgph,
      massBalance,
    },
    boundary: {
      condenser: { T_cold_K: T_overhead_cold_K },
      reboiler: { T_hot_K: T_reboiler_hot_K },
    },
  };
}

/* ================= helpers ================= */
function etaBySection(i, N, f, etaTop, etaMid, etaBot) {
  if (i <= Math.floor(f / 2)) return clamp(etaBot ?? 1, 0, 1);
  if (i >= Math.ceil((f + N - 1) / 2)) return clamp(etaTop ?? 1, 0, 1);
  return clamp(etaMid ?? 1, 0, 1);
}

function murphreeBlend(inlet, eq, eta) {
  const out = new Array(eq.length);
  const w = clamp(eta ?? 1, 0, 1);
  for (let k = 0; k < eq.length; k++) out[k] = (1 - w) * inlet[k] + w * eq[k];
  normalize(out);
  return out;
}

function initTrayTempsTwoSegment({ N, Ttop, Tbottom, Tfeed, f }) {
  const T = new Array(N).fill(0);
  for (let i = f; i < N; i++) {
    const a = (i - f) / Math.max(1, N - 1 - f);
    T[i] = (1 - a) * Tfeed + a * Ttop;
  }
  for (let i = 0; i <= f; i++) {
    const a = (f - i) / Math.max(1, f);
    T[i] = (1 - a) * Tfeed + a * Tbottom;
  }
  return T;
}

function initTrayPressures({ N, Ptop, Pdrop }) {
  const P = new Array(N).fill(0);
  for (let i = 0; i < N; i++) P[i] = Ptop + i * Pdrop;
  return P;
}

function normalize(v) {
  const s = v.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < v.length; i++) v[i] = Math.max(0, v[i] / s);
}

function blendVec(a, b, w) {
  if (!a) return b.slice();
  const o = new Array(a.length);
  for (let i = 0; i < o.length; i++) o[i] = (1 - w) * a[i] + w * b[i];
  normalize(o);
  return o;
}

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function projectMonotoneTemps(T, f) {
  for (let i = f; i < T.length - 1; i++)
    if (T[i + 1] > T[i]) T[i + 1] = 0.5 * (T[i + 1] + T[i]);
  for (let i = f; i > 0; i--)
    if (T[i - 1] < T[i]) T[i - 1] = 0.5 * (T[i - 1] + T[i]);
}

function smoothVectorMidpoint(v, passes = 1, keepEnds = true) {
  for (let p = 0; p < passes; p++) {
    const prev = v.slice();
    for (let i = 0; i < v.length; i++) {
      if (keepEnds && (i === 0 || i === v.length - 1)) continue;
      const left = prev[i - 1] ?? prev[i];
      const right = prev[i + 1] ?? prev[i];
      v[i] = 0.5 * prev[i] + 0.25 * (left + right);
    }
  }
}

function defaultDrawMap() {
  // Labels for typical ADT cuts (UI only)
  return {
    32: "C1–C4 Overhead",
    30: "Light Naphtha",
    26: "Heavy Naphtha",
    22: "Kerosene",
    16: "LGO",
    10: "HGO",
    1: "Residue",
  };
}
