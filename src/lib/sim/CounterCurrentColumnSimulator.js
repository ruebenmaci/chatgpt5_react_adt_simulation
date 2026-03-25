// CounterCurrentColumnSimulator.js (converging, synchronous)
// PH-flash column with PI control on condenser/reboiler and Murphree tray efficiencies.
// Side-draws are removed INSIDE the iteration so internals reflect mass loss.
// After convergence, products (D + Σ side draws + B) are scaled so Σ products = feedRate_kgph,
// while INTERNAL traffic is shown on a feed-anchored basis for realistic magnitudes.

import {
  flashPH,
  flashPH_saturated,
  equilibriumEnthalpy_TP,
} from "../thermo/PHFlash";
import { hVap, hLiq } from "../thermo/Enthalpy";
import { getEOSForTray } from "../thermo/EOSK";

export function simulateColumn({
  crudeKey = null,
  components,
  feedZ,
  feedTray,
  Tfeed,
  Ttop,
  Tbottom,
  eosMode = "auto",
  eosManual = null,
  Ptop,
  Pdrop,
  trays = 32,

  refluxRatio = 2.0,
  // In a real ADU/CDU there isn't a simple "reboiler"; stripping steam + furnace
  // provide vaporization. Keep the default Vb/B small to avoid unphysical 100% boilup.
  reboilRatio = 0.06,
  // Reboiler duty input (kW). How it's used depends on reboilerSpec.
  // Keep defaults moderate for a 100,000 kg/h demo case.
  Qr_kW: Qr_kW_in = 6000,

  // --- Boundary specification modes (UI-facing) ---
  // Condenser:
  //   - 'temperature': Tc = Ttop (input), Qc is calculated
  //   - 'duty':        Qc = Qc_kW_in (input), Tc floats
  condenserSpec = "temperature",
  Qc_kW: Qc_kW_in = -6000,

  // Reboiler:
  //   - 'duty':        Qr = Qr_kW_in (input), Treb floats
  //   - 'temperature': Treb = Tbottom (input), Qr floats
  //   - 'boilup':      Vb/B = reboilRatio (input), Qr floats
  reboilerSpec = "duty",
  condenserType = "total",
  reboilerType = "partial",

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
  // EOS selection (kept local so we never depend on an undefined helper).
  // trayIndex0 is 0-based: 0=bottom tray, (trays-1)=top.
  const pickEOS = (trayIndex0) =>
    getEOSForTray(trayIndex0, trays, crudeKey, eosMode, eosManual);
  const N = trays;
  const f = feedTray - 1;

  // Internal mass-flow scaling: internals are on a feed=1 basis (dimensionless).
  // Convert to kg/s so kW duties can be applied consistently as kJ/kg.
  const feed_kgps = Math.max(1e-12, feedRate_kgph / 3600);

  // OPTION A: Bottom temperature is controlled by Qr.
  // Do NOT enforce boil-up ratio at the same time (otherwise over-constrains the system).
  const enforceBoilupRatio = false;

  // Diagnostics (emit at iterPrint cadence to avoid flooding the run log)
  // Captures what the bottom tray ("reboiler-equivalent") PH flash actually computed.
  let lastReboilerDiag = null;

  // ---- Solver diagnostics (UI-facing; NOT sent to Run log) ----
  // These are returned for the UI to display a single diagnostic line above
  // the existing "Temperature spikes" message. This mirrors how HYSYS lets
  // users see why a spec may be hard to satisfy (e.g., duty limits / clamping).
  const diagnostics = [];
  const addDiag = (level, code, message, meta = null) => {
    diagnostics.push({
      level: String(level || "info"),
      code: String(code || ""),
      message: String(message || ""),
      ...(meta ? { meta } : {}),
    });
  };

  // Track common spec-limit events (used to generate diagnostics near the end).
  let rb_hitDutyMax = false;
  let rb_hitDutyMin = false;
  let rb_vfracClamped = false;
  let rb_vfracRaw = null;
  let rb_vfracUsed = null;
  let c_tcAtMin = false;
  let c_tcAtMax = false;

  // Wide temperature safety bounds for iteration (avoid pinning to Ttop).
  // Use these for internal iteration clamping; final displays can reference setpoints.
  const T_MIN = 250; // K
  const T_MAX = 900; // K
  // --- Boundary unit ops can be disabled for diagnostic parity runs ---
  // Treat null/empty spec as 'none'.
  const cModeRaw0 = condenserSpec;
  const cMode0 =
    cModeRaw0 == null || String(cModeRaw0).trim() === ""
      ? "none"
      : String(cModeRaw0).toLowerCase();
  const noCondenser =
    cMode0 === "none" || cMode0 === "off" || cMode0 === "disabled";

  const rbModeRaw0 = reboilerSpec;
  const rbMode0 =
    rbModeRaw0 == null || String(rbModeRaw0).trim() === ""
      ? "none"
      : String(rbModeRaw0).toLowerCase();
  const noReboiler =
    rbMode0 === "none" || rbMode0 === "off" || rbMode0 === "disabled";

  const refluxRatio_eff = noCondenser ? 0 : refluxRatio;

  // Condenser outlet temperature (may float if condenserSpec === 'duty')
  let Tc = clamp(Ttop, T_MIN, T_MAX);

  // Active setpoints (for reporting / UI)
  const Tc_set_K = clamp(Ttop, T_MIN, T_MAX);
  const Qc_set_kW = clamp(Qc_kW_in, -80000, 0);
  const Treb_set_K = clamp(Tbottom, T_MIN, T_MAX);

  const tick = (p) => {
    try {
      onProgress && onProgress(p);
    } catch {}
  };

  // Emit a line to the Run log (and console). App.jsx can forward onProgress({stage:'runlog', msg}) to your Run Log view.
  function emitRunLog(line) {
    const s = String(line ?? "");
    try {
      console.log(s);
    } catch {}
    try {
      // Optional: some UIs prefer explicit 'runlog' events
      onProgress && onProgress({ stage: "runlog", msg: s });
    } catch {}
    try {
      // Optional direct hook if you pass debug.onLog
      if (typeof debug?.onLog === "function") debug.onLog(s);
    } catch {}
  }

  const iterPrint = Number.isFinite(debug.iterPrint) ? debug.iterPrint : 5;
  const trayPrint = Number.isFinite(debug.trayPrint) ? debug.trayPrint : 1;

  // Initial T and P
  const T = initTrayTempsTwoSegment({ N, Ttop, Tbottom, Tfeed, f });
  const P = initTrayPressures({ N, Ptop, Pdrop });

  tick({ stage: "init", trays: N, feedTray, Ttop, Tbottom });

  // --- Run Log: one-time header (inputs) ---
  emitRunLog(
    `[HDR] crude=${
      crudeKey ?? ""
    } trays=${N} feedRate_kgph=${feedRate_kgph} feedTray=${feedTray} ` +
      `Ttop=${Ttop} Tbottom=${Tbottom} Tfeed=${Tfeed} Ptop=${Ptop} Pdrop=${Pdrop} ` +
      `condenserSpec=${condenserSpec} Qc_set_kW=${Qc_kW_in} ` +
      `reboilerSpec=${reboilerSpec} Qr_set_kW=${Qr_kW_in} reboilRatio_set=${reboilRatio} refluxRatio_set=${refluxRatio} ` +
      `eosMode=${eosMode} eosManual=${eosManual ?? ""}`,
  );

  // Crude-specific safeguards (default-off so Brent/WCS behavior is unchanged).
  // WTI has exhibited over-aggressive single-phase short-circuiting in PH flashes
  // when pseudo-component property sets are marginal.
  // NOTE:
  // We found WTI frequently getting forced into the PHFlash "singlePhase:V" shortcut
  // (many trays stuck at ~feed-T with V=1.0). This shortcut is useful for stability
  // when K-values are obviously all >1 or all <1, but for WTI it was triggering too
  // early and preventing the column from developing a realistic two-phase profile.
  //
  // So: disable the shortcut for WTI specifically.
  const disableSinglePhaseShortCircuit =
    /(^|\b)(wti|west\s+texas\s+intermediate)(\b|$)/i.test(
      String(crudeKey ?? ""),
    );
  const baseFlashOpts = {
    eosMode,
    eosManual,
    // Logging hook: emits to console AND to onProgress (Run log) when available.
    log: (s) => emitRunLog(s),
    // Only changes behavior for WTI.
    disableSinglePhaseShortCircuit,
  };

  // Feed PH flash at tray f
  //const Hfeed =
  //  0.5 * hVap(feedZ, T[f], components, P[f]) +
  //  0.5 * hLiq(feedZ, T[f], components, P[f]);
  // Compute EOS K-values at feed conditions
  // Get equilibrium state at feed conditions
  const eq = equilibriumEnthalpy_TP({
    z: feedZ,
    P: P[f],
    T: T[f],
    components,
    trayIndex: f,
    trays: N,
    ...baseFlashOpts,
  });

  const Hfeed = eq.H;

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
    ...baseFlashOpts,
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
  // Reboiler duty may be controlled (temperature/boilup modes) or fixed (duty mode)
  let Qr_kW = clamp(Qr_kW_in, 0, 80000);
  if (noReboiler) Qr_kW = 0;

  // PI integrators (used only when a boundary spec requires control)
  let ei_top_int = 0; // condenser
  let ei_bot_int = 0; // reboiler
  let last_Qc_kW = Qc_kW;
  let signFlips_Qc = 0;

  let B_dim_last = 0.7;
  let xB_last = feedZ.slice();
  let Treb_last = clamp(Tbottom, T_MIN, T_MAX);
  let Vfrac_reb_last = 0.0;

  // Side-draws (dimensionless, on feed=1 basis) for the *current iteration*.
  // This MUST be reset each iteration (do not accumulate across iterations).
  let sideDraw_dim = new Array(N).fill(0);

  // --------- Iterate ----------
  for (let iter = 0; iter < maxIter; iter++) {
    const Ttop_prev = T[N - 1];
    const Tbot_prev = T[0];
    // Reset per-iteration side draws
    sideDraw_dim = new Array(N).fill(0);

    if (iter % iterPrint === 0) {
      tick({ stage: "iter", iter, Ttop: T[N - 1], Tbot: T[0], Qc_kW, Qr_kW });

      // A) Confirm whether UI parameters are reaching the solver
      tick({
        stage: "diagInputs",
        iter,
        crude: crudeKey,
        Qr_kW,
        reboilRatio,
        eosMode,
        eosManual,
      });

      // --- Run Log: outer-iteration checkpoint ---
      emitRunLog(
        `[ITER] k=${iter} ` +
          `Tc=${Tc.toFixed(3)} Treb_last=${Treb_last.toFixed(3)} ` +
          `Qc_kW=${Qc_kW.toFixed(3)} Qr_kW=${Qr_kW.toFixed(3)} ` +
          `R=${Number(refluxRatio).toFixed(6)} Bset=${Number(
            reboilRatio,
          ).toFixed(6)} ` +
          `Ttop(trayN)=${T[N - 1].toFixed(3)} Tbot(tray1)=${T[0].toFixed(3)}`,
      );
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
      // Treat Tray 1 (index 0) as the REBOILER boundary drum (not an equilibrium stage).
      // The first equilibrium stage is Tray 2 (index 1).
      if (i === 0) {
        T[i] = clamp(Treb_last, T_MIN, T_MAX);
        V_up[i] = (1 - relax) * V_up[i] + relax * V_boil;
        Y_up[i] = blendVec(Y_up[i], y_boil, relax);
        next_L_dn[i] = 0;
        next_X_dn[i] = feedZ.slice();

        // Emit boundary tick events so the log includes tray=1.
        if (tick && trayPrint > 0 && i % trayPrint === 0) {
          tick({
            stage: "trayStart",
            iter,
            tray: i,
            trays: N,
            boundary: "reboiler",
          });
          tick({
            stage: "trayEnd",
            iter,
            tray: i,
            trays: N,
            boundary: "reboiler",
            dT: 0.0,
            Vfrac_eq: NaN,
          });
        }
        continue;
      }
      // Treat Tray N (index N-1) as the CONDENSER boundary drum (not an equilibrium stage).
      // The top equilibrium stage is Tray N-1 (index N-2).
      if (i === N - 1) {
        T[i] = Tc;
        V_up[i] = V_up[i - 1];
        Y_up[i] = Y_up[i - 1];
        next_L_dn[i] = 0;
        next_X_dn[i] = x_ref.slice();

        // Emit boundary tick events so the log includes tray=N.
        if (tick && trayPrint > 0 && i % trayPrint === 0) {
          tick({
            stage: "trayStart",
            iter,
            tray: i,
            trays: N,
            boundary: "condenser",
          });
          tick({
            stage: "trayEnd",
            iter,
            tray: i,
            trays: N,
            boundary: "condenser",
            dT: 0.0,
            Vfrac_eq: NaN,
          });
        }
        continue;
      }
      if (trayPrint > 0 && i % trayPrint === 0)
        tick({ stage: "trayStart", iter, tray: i, trays: N });

      const L_in = i === N - 1 ? L_ref : (L_dn[i + 1] ?? L_ref);
      const x_in = i === N - 1 ? x_ref : (X_dn[i + 1] ?? x_ref);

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
      const T_liq_in = i === N - 1 ? Tc : Tlin;

      const Hmix =
        (V_in * Hvap_carry +
          L_in * hLiq(x_in, T_liq_in, components, P[i]) +
          addV * hVap(yf, TfeedSolved, components, P[i]) +
          addL * hLiq(xf, TfeedSolved, components, P[i])) /
        Math.max(1e-12, M);

      const Htarget = Hmix;

      // Precompute inlet enthalpy terms so we can log the same fields as C++.
      const hL_in = hLiq(x_in, T_liq_in, components, P[i]);
      const hV_feed = hVap(yf, TfeedSolved, components, P[i]);
      const hL_feed = hLiq(xf, TfeedSolved, components, P[i]);
      const Hnum =
        V_in * Hvap_carry + L_in * hL_in + addV * hV_feed + addL * hL_feed;

      // [PH_Z]
      let zmin = Infinity,
        zmax = -Infinity,
        zsum = 0;
      for (let k = 0; k < z.length; k++) {
        const v = z[k];
        zsum += v;
        if (v < zmin) zmin = v;
        if (v > zmax) zmax = v;
      }

      let line = `[PH_Z] tray=${i + 1}`;
      const n = Math.min(components?.length ?? 0, z.length);
      for (let j = 0; j < n; j++) {
        const c = components[j];
        line +=
          ` comp[${j}]=${c?.name ?? `C${j + 1}`}` +
          ` z[${j}]=${Number(z[j]).toFixed(6)}`;
      }
      // React doesn't carry kij here (handled inside EOSK in the thermo layer)
      line += ` kij.size=null Zmin=${Number(zmin).toFixed(6)} Zmax=${Number(
        zmax,
      ).toFixed(6)} Zsum=${Number(zsum).toFixed(6)}`;
      emitRunLog(line);

      // [PH_FLASH_IN]
      const T_vap_in_used = clamp(T[i - 1], T_MIN, T_MAX);
      line =
        `[PH_FLASH_IN] tray=${i + 1}` +
        ` P=${Number(P[i]).toFixed(6)}` +
        ` Tseed=${Number(T[i]).toFixed(6)}` +
        ` T_vap_in_used=${Number(T_vap_in_used).toFixed(6)}` +
        ` T_liq_in_used=${Number(T_liq_in).toFixed(6)}` +
        ` TfeedSolved=${Number(TfeedSolved).toFixed(6)}` +
        ` M=${Number(M).toFixed(6)}` +
        ` V_in=${Number(V_in).toFixed(6)}` +
        ` L_in=${Number(L_in).toFixed(6)}` +
        ` addV=${Number(addV).toFixed(6)}` +
        ` addL=${Number(addL).toFixed(6)}` +
        ` hV_in=${Number(Hvap_carry).toFixed(6)}` +
        ` hL_in=${Number(hL_in).toFixed(6)}` +
        ` hV_feed=${Number(hV_feed).toFixed(6)}` +
        ` hL_feed=${Number(hL_feed).toFixed(6)}` +
        ` Hnum=${Number(Hnum).toFixed(6)}` +
        ` Hmix=${Number(Hmix).toFixed(6)}`;
      emitRunLog(line);

      // [PH_COMP] (first N components, default 6)
      const nn = Math.min(
        Number.isFinite(debug?.phDiagCompCount) ? debug.phDiagCompCount : 6,
        components?.length ?? 0,
      );
      let s = "";
      for (let j = 0; j < nn; j++) {
        const c = components[j] || {};
        s +=
          `[PH_COMP] tray=${i + 1}` +
          ` ${c?.name ?? `C${j + 1}`}` +
          `(Tc=${Number(c?.Tc ?? NaN).toFixed(6)}` +
          `,Pc=${Number(c?.Pc ?? NaN).toFixed(6)}` +
          `,w=${Number(c?.omega ?? NaN).toFixed(6)}` +
          `,MW=${Number(c?.MW ?? NaN).toFixed(6)}` +
          `,delta=${Number(c?.delta ?? NaN).toFixed(6)}` +
          `)`;
      }
      emitRunLog(s);

      // Tray efficiency (Murphree) by section.
      // We apply it inside EOSK (via an effective K-value) so that RR + PH flash see a consistent, softened equilibrium.
      const etaV = etaBySection(
        i,
        N,
        f,
        murphree.etaV_top,
        murphree.etaV_mid,
        murphree.etaV_bot,
      );

      const ans = flashPH({
        P: P[i],
        z,
        Htarget,
        components,
        trayIndex: i,
        trays: N,
        Tseed: T[i],
        ...baseFlashOpts,
      });
      const {
        T: Tnew,
        V: Vfrac_eq,
        x: x_eq,
        y: y_eq,
        status: phStatus,
        singlePhase: phSinglePhase,
        dH: ph_dH,
        Hcalc: ph_Hcalc,
      } = ans;

      // B) Log what the reboiler-equivalent (bottom tray) PH flash actually computes
      // IMPORTANT: use the actual liquid downflow into the reboiler (L_in) via Hmix, NOT the bottoms draw.
      if (i === 0 && iter % iterPrint === 0) {
        const V_out = M * Vfrac_eq;
        const L_out = Math.max(0, M - V_out);
        const dH_outin_kJkg = ph_Hcalc - Hmix; // actual outlet - inlet (kJ/kg)
        const dH_req_kJkg = Htarget - Hmix; // implied by the energy balance (kJ/kg)
        lastReboilerDiag = {
          iter,
          T_K: Tnew,
          Vfrac: Vfrac_eq,
          Hin: Hmix,
          Htarget,
          Hout: ph_Hcalc,
          dH_outin_kJkg,
          dH_req_kJkg,
          dH_solver: ph_dH,
          V_out_kgps: V_out * feed_kgps,
          L_out_kgps: L_out * feed_kgps,
          status: phStatus,
          singlePhase: phSinglePhase,
        };
      }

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

      // Apply Murphree vapor efficiency (standard definition):
      //   y_out = y_in + etaV * (y_eq - y_in)
      // where y_in is the vapor entering from the tray below and y_eq is the ideal equilibrium vapor.
      // x_eff is back-calculated from the component material balance to maintain consistency.
      let y_out, x_eff;
      if (
        Array.isArray(y_eq) &&
        Array.isArray(x_eq) &&
        Vfrac_eq > 1e-6 &&
        Vfrac_eq < 1 - 1e-6 &&
        etaV < 1 - 1e-9
      ) {
        // Two-phase tray with sub-unity efficiency: apply Murphree correction
        const y_out_raw = y_eq.map(
          (yeq_k, k) => y_in[k] + etaV * (yeq_k - y_in[k]),
        );
        const sy_out = y_out_raw.reduce((a, b) => a + b, 0) || 1;
        y_out = y_out_raw.map((v) => v / sy_out);
        // Back-calculate x from component balance: x_k = (z_k*M - V_out*y_out_k) / L_out
        const V_eff = Vfrac_eq * M;
        const L_eff = Math.max(1e-12, (1 - Vfrac_eq) * M);
        const x_out_raw = z.map((zk, k) =>
          Math.max(0, (zk * M - V_eff * y_out[k]) / L_eff),
        );
        const sx_out = x_out_raw.reduce((a, b) => a + b, 0) || 1;
        x_eff = x_out_raw.map((v) => v / sx_out);
      } else {
        // Single-phase tray or etaV = 1: leaving compositions equal equilibrium values
        y_out = y_eq;
        x_eff = x_eq;
      }

      const epsFlow = 1e-12;
      let V_out = Math.max(epsFlow * M, Vfrac_eq * M);
      let L_out = Math.max(epsFlow * M, (1 - Vfrac_eq) * M);

      // Apply side-draw (liquid)
      const fDraw = i === 0 ? 0 : clamp(Number(sideDrawSpecs[i] ?? 0), 0, 0.5);
      if (fDraw > 0 && L_out > 1e-10) {
        const L_before = L_out;
        const V_before = V_out;
        const M_before = M;

        const L_draw_i = Math.min(fDraw * L_out, Math.max(0, L_out - 1e-12));
        L_out = Math.max(0, L_out - L_draw_i);
        sideDraw_dim[i] = L_draw_i;

        // --- Run Log: side-draw checkpoint (on internal/feed basis) ---
        // NOTE: during iteration we only have the internal (feed=1) basis. Convert to kg/h using feedRate_kgph.
        const tray1 = i + 1;
        const label =
          typeof drawLabels === "object" && drawLabels !== null
            ? drawLabels[tray1] || drawLabels[i] || `Draw@${tray1}`
            : `Draw@${tray1}`;

        emitRunLog(
          `[DRAW] tray=${tray1} name=${label} fDraw=${fDraw.toFixed(6)} ` +
            `L_before_dim=${L_before.toExponential(
              6,
            )} V_before_dim=${V_before.toExponential(6)} ` +
            `draw_dim=${L_draw_i.toExponential(
              6,
            )} L_after_dim=${L_out.toExponential(6)} ` +
            `L_before_kgph=${(L_before * feedRate_kgph).toFixed(3)} ` +
            `draw_kgph=${(L_draw_i * feedRate_kgph).toFixed(3)} ` +
            `L_after_kgph=${(L_out * feedRate_kgph).toFixed(3)}`,
        );
      }

      V_up[i] = (1 - relax) * V_up[i] + relax * V_out;
      Y_up[i] = blendVec(Y_up[i], y_out, relax);
      next_L_dn[i] = L_out;
      next_X_dn[i] = x_eff;

      // Capture reboiler-adjacent tray flows for optional diagnostics (UI only).
      // Intentionally do NOT emit these to the Run log.
      if (i === 0 && iter % iterPrint === 0 && lastReboilerDiag) {
        lastReboilerDiag.V_out_kgps = V_out;
        lastReboilerDiag.L_out_kgps = L_out;
      }

      V_in = V_out;
      y_in = y_out;

      // update carry-over vapor enthalpy using the vapor leaving this tray at its (updated) tray temperature
      Hvap_carry = hVap(y_out, T[i], components, P[i]);

      if (trayPrint > 0 && i % trayPrint === 0) {
        tick({
          stage: "trayEnd",
          iter,
          tray: i,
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

    // --- Unit operations: total condenser + reboiler ---

    // Total condenser.
    // - temperature spec: Tc fixed, compute Qc from HB.
    // - duty spec:        Qc fixed, solve for Tc.
    // Always split condensed liquid into distillate + reflux using refluxRatio.
    const V_top = V_up[N - 2];
    const y_top = Y_up[N - 2];

    // If condenser is removed (open top), there is no reflux; all overhead vapor leaves as distillate.
    const D = noCondenser ? V_top : V_top / Math.max(1e-6, 1 + refluxRatio_eff);
    const Lref_new = noCondenser ? 0 : refluxRatio_eff * D;
    const xref_new = y_top.slice();

    // Condenser energy balance
    const mV_in_kgps = V_top * feed_kgps;
    const hV_in = hVap(
      y_top,
      clamp(T[N - 2], T_MIN, T_MAX),
      components,
      P[N - 2],
    );

    const cMode = cMode0;
    if (noCondenser) {
      // Open-top / no condenser: no heat removal here; Tc is informational only.
      Qc_kW = 0;
      Tc = clamp(T[N - 2], T_MIN, T_MAX);
    } else if (cMode === "duty") {
      // Hold Qc fixed and solve Tc.
      Qc_kW = Qc_set_kW;
      Tc = solveCondenserTcFromDuty({
        y: y_top,
        components,
        P: P[N - 1],
        mV_in_kgps,
        hV_in,
        Qc_target_kW: Qc_kW,
        Tseed: Tc,
        T_MIN,
        T_MAX,
      });
      if (Tc <= T_MIN + 1e-6) c_tcAtMin = true;
      if (Tc >= T_MAX - 1e-6) c_tcAtMax = true;
    } else {
      // Hold Tc fixed (Ttop input) and compute Qc.
      // NOTE: "reflux" spec is treated as an overhead split spec; the condenser
      // energy side defaults to temperature-fixed unless the user explicitly
      // selects Duty (Qc).
      Tc = Tc_set_K;
      const hL_out = hLiq(y_top, Tc, components, P[N - 1]);
      const Qc_HB_kW = -mV_in_kgps * (hV_in - hL_out);
      Qc_kW = clamp(Qc_HB_kW, -80000, 0);
    }

    // Reboiler.
    // - duty spec:        Qr fixed, Treb floats
    // - temperature spec: Treb fixed (Tbottom input), Qr floats
    // - boilup spec:      Vb/B fixed (reboilRatio input), Qr floats
    // Liquid from bottom tray (tray 1, index 0) flows to the reboiler; reboiler returns boil-up vapor and bottoms product.
    // Reboiler feed is the liquid leaving Tray 2 (index 1) downward into the reboiler drum.
    const L_to_reb = Math.max(1e-12, next_L_dn[1] ?? next_L_dn[0]);
    const x_to_reb = (next_X_dn[1] ?? next_X_dn[0] ?? feedZ).slice();

    const mL_in_kgps = L_to_reb * feed_kgps;
    const Hin_reb = hLiq(x_to_reb, clamp(T[1], T_MIN, T_MAX), components, P[0]);
    // Units:
    // - Hin_reb is in kJ/kg
    // - Qr_kW is kJ/s
    // - Dividing by mass flow (kg/s) yields kJ/kg
    // Therefore: do NOT divide by 1000 here.
    const Htarget_reb = Hin_reb + Qr_kW / Math.max(1e-12, mL_in_kgps);

    // OPTION 2 (recommended): saturated reboiler model.
    // Constrain the PH solve to the saturation envelope [Tbub, Tdew]
    // and clamp if the requested duty would otherwise require superheat.
    // If the reboiler is removed (open bottom), simply pass the liquid out as bottoms with no boil-up.
    // This is a diagnostic mode to isolate column parity without boundary unit ops.
    let reb = null;
    if (!noReboiler) {
      reb = flashPH_saturated({
        P: P[0],
        z: x_to_reb,
        Htarget: Htarget_reb,
        components,
        eos: pickEOS(0),
        trayIndex: 0,
        Tseed: clamp(T[1], T_MIN, T_MAX),
        log: baseFlashOpts.log,
      });
    } else {
      // Minimal "null reboiler": no duty, no boil-up. Temperature is informational only.
      Qr_kW = 0;
      reb = {
        T: clamp(Treb_set_K, T_MIN, T_MAX),
        V: 0,
        x: x_to_reb.slice(),
        y: x_to_reb.slice(),
      };
    }

    const Treb = clamp(reb.T, T_MIN, T_MAX);

    // Fix option 2 (more physical): treat Tray 1 as a *partial reboiler*.
    // A partial reboiler must produce *both* boil-up vapor and a liquid bottoms stream.
    // When the energy request would drive the saturated flash to V=1, HYSYS/UniSim
    // conceptually transitions to superheat; but our column needs a liquid bottoms.
    // So we cap V below 1.0 to prevent a "dry" reboiler (B=0).
    // Using 0.95 (instead of 0.995) ensures a clearly non-zero liquid bottoms stream
    // and avoids UI rounding showing V*=1.000.
    // Reboiler vapor fraction limiting
    // - Partial reboiler: keep a meaningful liquid bottoms stream (avoid a dry reboiler)
    // - Total reboiler: allow higher boil-up, but still prevent exactly-zero bottoms (numerical stability)
    const rbType = String(reboilerType || "partial").toLowerCase();
    const VFRAC_REB_MAX_USER = rbType === "total" ? 0.999 : 0.95;
    // Ensure at least a tiny bottoms fraction remains so B doesn't collapse to 0 from rounding.
    const MIN_B_DIM = 1e-4;
    const maxVByBmin = 1 - MIN_B_DIM / Math.max(1e-12, L_to_reb);
    const VFRAC_REB_MAX = Math.min(VFRAC_REB_MAX_USER, maxVByBmin);
    const Vfrac_raw = clamp(reb.V, 0, 1);
    const Vfrac_reb = Math.min(VFRAC_REB_MAX, Vfrac_raw);
    rb_vfracRaw = Vfrac_raw;
    rb_vfracUsed = Vfrac_reb;
    if (Vfrac_raw > VFRAC_REB_MAX + 1e-8) rb_vfracClamped = true;
    Vfrac_reb_last = Vfrac_reb;

    const Vboil_new = noReboiler ? 0 : Math.max(1e-12, L_to_reb * Vfrac_reb);
    const B_new = Math.max(1e-12, L_to_reb * (1 - Vfrac_reb));
    const yboil_new = (reb.y ?? x_to_reb).slice();
    const xB_new = (reb.x ?? x_to_reb).slice();

    // Reboiler controller (updates Qr_kW for the NEXT iteration in temperature/boilup modes)
    const rbMode = rbMode0;
    if (noReboiler) {
      // Keep Qr pinned to 0 in this diagnostic/open-bottom mode.
      Qr_kW = 0;
    } else if (rbMode === "temperature") {
      const eT = Treb_set_K - Treb;
      ei_bot_int += eT;
      const Qr_proposed = Qr_kW + Kr_Q * eT + Ki_Q * ei_bot_int;
      Qr_kW = clamp(Qr_proposed, 0, 80000);
      if (Qr_kW <= 1e-9 && Qr_proposed < 0) rb_hitDutyMin = true;
      if (Qr_kW >= 80000 - 1e-9 && Qr_proposed > 80000) rb_hitDutyMax = true;
      if (iter % iterPrint === 0) {
        tick({ stage: "controller", iter, Qc_kW, Qr_kW, e_bot: eT, tol: 0 });
      }
    } else if (rbMode === "boilup") {
      const ratio = Vboil_new / Math.max(1e-12, B_new);
      const eR = (reboilRatio || 0) - ratio;
      ei_bot_int += eR;
      // Ratio is dimensionless; use stronger gains than kW/K.
      const K_ratio = 20000;
      const Ki_ratio = 2000;
      const Qr_proposed = Qr_kW + K_ratio * eR + Ki_ratio * ei_bot_int;
      Qr_kW = clamp(Qr_proposed, 0, 80000);
      if (Qr_kW <= 1e-9 && Qr_proposed < 0) rb_hitDutyMin = true;
      if (Qr_kW >= 80000 - 1e-9 && Qr_proposed > 80000) rb_hitDutyMax = true;
      if (iter % iterPrint === 0) {
        tick({ stage: "controller", iter, Qc_kW, Qr_kW, e_bot: eR, tol: 0 });
      }
    } else {
      // duty mode: keep Qr fixed
      Qr_kW = clamp(Qr_kW_in, 0, 80000);
    }

    // Reboiler drum temperature is Treb; couple Tray 2 (index 1) gently toward Treb to reduce stiffness.
    T[0] = Treb;
    if (N > 1) T[1] = clamp(0.85 * T[1] + 0.15 * Treb, T_MIN, T_MAX);

    // push downflow
    // L_dn[i] represents the liquid *leaving tray i* downward to tray i-1 (feed-anchored basis).
    // So we should relax it toward the newly computed next_L_dn[i] from this iteration.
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

    // Capture pre-relaxation values for convergence check BEFORE updating L_ref / V_boil.
    const L_ref_preRelax = L_ref;
    const V_boil_preRelax = V_boil;

    // update boundary recycles (relaxed)
    L_ref = (1 - relax) * L_ref + relax * Lref_new;
    x_ref = blendVec(x_ref, xref_new, relax);
    V_boil = (1 - relax) * V_boil + relax * Vboil_new;
    y_boil = blendVec(y_boil, yboil_new, relax);

    // Store bottoms product (dimensionless) for final reporting.
    B_dim_last = B_new;
    xB_last = xB_new;
    Treb_last = Treb;

    // Basic convergence metric: change in boundary recycles relative to the
    // PRE-relaxation values (fixes the previous bug where post-relaxation L_ref / V_boil
    // were used, making the tolerance effectively 1/(1-relax) times too loose).
    const residSplit = Math.max(
      Math.abs(Lref_new - L_ref_preRelax),
      Math.abs(Vboil_new - V_boil_preRelax),
    );

    if (iter % iterPrint === 0) {
      tick({
        stage: "units",
        iter,
        Tc_K: Tc,
        Qc_kW,
        Treb_K: Treb,
        Qr_kW,
        Vboil_dim: Vboil_new,
        B_dim: B_new,
        resid: residSplit,
      });

      // --- Run Log: unit-ops checkpoint ---
      emitRunLog(
        `[UNITS] k=${iter} ` +
          `condenserSpec=${String(condenserSpec)} cMode=${String(
            cMode,
          )} Tc=${Tc.toFixed(3)} Qc_kW=${Qc_kW.toFixed(3)} ` +
          `reboilerSpec=${String(reboilerSpec)} rbMode=${String(
            rbMode,
          )} Treb=${Treb.toFixed(3)} Qr_kW=${Qr_kW.toFixed(3)} ` +
          `Vboil_dim=${Vboil_new.toExponential(6)} B_dim=${B_new.toExponential(
            6,
          )} resid=${residSplit.toExponential(6)}`,
      );
    }

    // convergence
    const tolSplit = 1e-4;
    const tolTemp = 0.3;
    const splitOK =
      Math.abs(Lref_new - L_ref_preRelax) < tolSplit &&
      Math.abs(Vboil_new - V_boil_preRelax) < tolSplit;
    const tempOK =
      Math.max(Math.abs(T[N - 1] - Ttop_prev), Math.abs(T[0] - Tbot_prev)) <
      tolTemp;
    const Qstable = Math.abs(Qc_kW - last_Qc_kW) < 50;
    last_Qc_kW = Qc_kW;

    if (splitOK && tempOK && iter > 10) {
      tick({ stage: "converged", iter, resid: residSplit });
      break;
    }

    // Fallback: if splits and duties are stable for a long time AND temperatures are nearly within tolerance,
    // allow exit to avoid excessive runtime.
    const tempNearlyOK =
      Math.max(Math.abs(T[N - 1] - Ttop_prev), Math.abs(T[0] - Tbot_prev)) <
      2 * tolTemp;
    if (splitOK && Qstable && tempNearlyOK && iter > 200) {
      tick({ stage: "near-converged", iter, resid: residSplit });
      break;
    }
  }

  // ---------- Dimensionless products ----------
  const V_top_final = V_up[N - 2];
  const L_to_reb_final = L_dn[0];

  const D_dim = noCondenser
    ? V_top_final
    : V_top_final / Math.max(1e-6, 1 + refluxRatio_eff);
  const B_dim = Math.max(0, B_dim_last);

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

  // --- Run Log: product scaling checkpoint ---
  emitRunLog(
    `[SCALE] D_dim=${D_dim.toExponential(6)} B_dim=${B_dim.toExponential(6)} ` +
      `side_dim=${totalSide_dim.toExponential(
        6,
      )} total_dim=${totalProducts_dim.toExponential(6)} ` +
      `mScale_products=${mScale_products.toExponential(
        6,
      )} mScale_internal=${mScale_internal.toExponential(6)} ` +
      `D_kgph=${D_kgph.toFixed(3)} B_kgph=${B_kgph.toFixed(
        3,
      )} side_kgph_sum=${sideDraws_kgph.reduce((a, b) => a + b, 0).toFixed(3)}`,
  );

  // Internal boundary recycles (display only)
  const L_ref_kgph = L_ref * mScale_internal;
  const V_boil_kgph = V_boil * mScale_internal;

  // ---------- Final reporting ----------
  const traysOut = new Array(N);
  for (let i = 0; i < N; i++) {
    // Boundary drums (unit ops)
    if (i === 0) {
      // Reboiler drum
      // Expose the partial-reboiler identity on a *product basis* so the UI can display it:
      //   B = (1 - V_frac) * F_reb
      // where F_reb is the (liquid) feed entering the reboiler.
      const Vreb = clamp(Vfrac_reb_last, 0, 1);
      const Freb_kgph = B_kgph / Math.max(1e-12, 1 - Vreb);
      traysOut[i] = {
        i: 1,
        T: clamp(Treb_last, T_MIN, T_MAX),
        T_internal: clamp(Treb_last, T_MIN, T_MAX),
        P: P[i],
        V: Vreb,
        x: xB_last.slice(),
        y: y_boil.slice(),
        // Run Results columns (no PH solve here; keep NaN for parity with C++ single-phase rows)
        Kmin: NaN,
        Kmax: NaN,
        Htarget: NaN,
        Hcalc: NaN,
        dH: NaN,
        m_vap_up_kgph: V_boil * mScale_internal,
        // For the reboiler "tray", the relevant liquid stream is the *bottoms product*.
        // Showing this here avoids the confusing "L↓=0" even when a bottoms draw exists.
        m_liq_dn_kgph: B_kgph,
        // Product-basis reboiler feed implied by the partial-reboiler split identity.
        // (Used for display only.)
        reboilerFeed_kgph: Freb_kgph,
        bottomsFromSplit_kgph: (1 - Vreb) * Freb_kgph,
        sideDraw_kgph: 0.0,
        sideDraw_frac: 0.0,
      };
      continue;
    }
    if (i === N - 1) {
      // Condenser drum.
      // - Normal mode: total condenser => all liquid at Tc (V=0), reflux provided by refluxRatio
      // - No-condenser mode: open top => no reflux, overhead leaves as vapor product (V=1) and Qc=0
      const yTop = (Y_up[i - 1] ?? feedZ).slice();
      traysOut[i] = {
        i: N,
        T: Tc,
        T_internal: Tc,
        P: P[i],
        V: noCondenser ? 1.0 : 0.0,
        x: noCondenser ? yTop.slice() : x_ref.slice(),
        y: yTop,
        // Run Results columns (boundary unit op row)
        Kmin: NaN,
        Kmax: NaN,
        Htarget: NaN,
        Hcalc: NaN,
        dH: NaN,
        m_vap_up_kgph: noCondenser ? V_up[N - 2] * mScale_internal : 0.0,
        m_liq_dn_kgph: noCondenser ? 0.0 : L_ref * mScale_internal,
        sideDraw_kgph: 0.0,
        sideDraw_frac: 0.0,
      };
      continue;
    }
    const L_in = i === N - 1 ? L_ref : (L_dn[i + 1] ?? L_ref);
    const x_in = i === N - 1 ? x_ref : (X_dn[i + 1] ?? x_ref);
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
    const T_liq_in = i === N - 1 ? Tc : Tlin;
    const Hmix =
      (V_in * hVap(y_in, Tvin, components, P[i]) +
        L_in * hLiq(x_in, T_liq_in, components, P[i]) +
        addV * hVap(yf, T[i], components, P[i]) +
        addL * hLiq(xf, T[i], components, P[i])) /
      Math.max(1e-12, M);

    // The production flash for final properties (trays are adiabatic; condenser/reboiler are separate units)
    const Htarget = Hmix;

    const etaV = etaBySection(
      i,
      N,
      f,
      murphree.etaV_top,
      murphree.etaV_mid,
      murphree.etaV_bot,
    );

    const flash = flashPH({
      P: P[i],
      z,
      Htarget,
      components,
      trayIndex: i,
      trays: N,
      Tseed: T[i],
    });

    const Tfin_withQ = flash?.T;
    const Vfrac_eq = flash?.V;
    const x_eq = flash?.x;
    const y_eq = flash?.y;

    // Run Results columns: K-range + PH balance (when available)
    const K = flash?.K;
    let Kmin = NaN;
    let Kmax = NaN;
    if (Array.isArray(K) && K.length) {
      Kmin = Infinity;
      Kmax = -Infinity;
      for (const v of K) {
        if (!Number.isFinite(v)) continue;
        if (v < Kmin) Kmin = v;
        if (v > Kmax) Kmax = v;
      }
      if (Kmin === Infinity) Kmin = NaN;
      if (Kmax === -Infinity) Kmax = NaN;
    }

    const dH = Number.isFinite(flash?.dH) ? flash.dH : NaN;
    const Hcalc = Number.isFinite(dH) ? Htarget + dH : NaN;

    // Apply Murphree vapor efficiency post-flash (standard definition):
    //   y_eff = y_in + etaV * (y_eq - y_in), x_eff back-calculated from component balance.
    let y_eff, x_eff;
    if (
      Array.isArray(y_eq) &&
      Array.isArray(x_eq) &&
      Number.isFinite(Vfrac_eq) &&
      Vfrac_eq > 1e-6 &&
      Vfrac_eq < 1 - 1e-6 &&
      etaV < 1 - 1e-9
    ) {
      const y_eff_raw = y_eq.map(
        (yeq_k, k) => y_in[k] + etaV * (yeq_k - y_in[k]),
      );
      const sy_eff = y_eff_raw.reduce((a, b) => a + b, 0) || 1;
      y_eff = y_eff_raw.map((v) => v / sy_eff);
      const V_eff = Vfrac_eq * M;
      const L_eff = Math.max(1e-12, (1 - Vfrac_eq) * M);
      const x_eff_raw = z.map((zk, k) =>
        Math.max(0, (zk * M - V_eff * y_eff[k]) / L_eff),
      );
      const sx_eff = x_eff_raw.reduce((a, b) => a + b, 0) || 1;
      x_eff = x_eff_raw.map((v) => v / sx_eff);
    } else {
      y_eff = y_eq;
      x_eff = x_eq;
    }

    // small reporting relax on the **internal** T (keep with-Q for internal state)
    // Display the *tray* temperature used by the solver (includes utility duty at boundaries).
    const T_internal = clamp(Tfin_withQ, T_MIN, T_MAX);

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
      // RunResultsPanel expects these names (matches C++ app CSV)
      DrawTarget_kgph: sideDraws_kgph[i] || 0,
      DrawActual_kgph: sideDraws_kgph[i] || 0,
      sideDraw_frac: clamp(Number(sideDrawSpecs[i] ?? 0), 0, 0.5),
      Kmin,
      Kmax,
      Htarget,
      Hcalc,
      dH,
    };
  }

  const Vs = traysOut.map((t) => t.V);
  smoothVectorMidpoint(Vs, 1, true);
  for (let i = 0; i < N; i++) traysOut[i].V = clamp(Vs[i], 0, 1);

  const reflux_fraction = clamp(
    L_ref / Math.max(1e-6, L_ref + V_up[N - 1]) || 0,
    0,
    1,
  );
  const boilup_fraction = clamp(
    V_boil / Math.max(1e-6, V_boil + B_dim_last) || 0,
    0,
    1,
  );

  // ---------- UI diagnostics (single-line banner uses the highest-severity item) ----------
  // Always provide a concise "what is being solved" message.
  {
    const cMode = String(condenserSpec || "temperature").toLowerCase();
    const rbMode = String(reboilerSpec || "duty").toLowerCase();

    const cText =
      cMode === "duty"
        ? "Condenser spec: Duty (Tc calculated)"
        : "Condenser spec: Temperature (Qc calculated)";
    const rText =
      rbMode === "temperature"
        ? "Reboiler spec: Temperature (Qr calculated)"
        : rbMode === "boilup"
          ? "Reboiler spec: Boilup ratio (Qr calculated)"
          : "Reboiler spec: Duty (Treb calculated)";
    addDiag("info", "ACTIVE_SPECS", `${cText} | ${rText}`);

    if (rb_vfracClamped) {
      addDiag(
        "warning",
        "REB_VFRAC_CLAMP",
        `Reboiler vapor fraction limited to keep a liquid bottoms draw (V used=${(
          rb_vfracUsed ?? 0
        ).toFixed(3)}; raw=${(rb_vfracRaw ?? 0).toFixed(3)}).`,
      );
    }
    if (rb_hitDutyMax) {
      addDiag(
        "warning",
        "REB_Q_MAX",
        "Reboiler duty hit the upper limit (Qr clamped), so the selected spec may not be fully achievable.",
      );
    }
    if (rb_hitDutyMin) {
      addDiag(
        "warning",
        "REB_Q_MIN",
        "Reboiler duty hit the lower limit (Qr clamped), so the selected spec may not be fully achievable.",
      );
    }
    if (c_tcAtMin || c_tcAtMax) {
      addDiag(
        "warning",
        "COND_T_LIMIT",
        "Condenser temperature reached an internal safety limit while solving the duty spec.",
      );
    }
  }

  tick({ stage: "final", status: "OK" });

  const T_overhead_cold_K = Tc;
  const T_reboiler_hot_K = Treb_last;

  // Mass balance summary (products only)
  const massBalance = {
    feed_kgph: feedRate_kgph,
    overhead_kgph: D_kgph,
    sideDraws_kgph,
    bottoms_kgph: B_kgph,
    totalProducts_kgph:
      D_kgph + B_kgph + sideDraws_kgph.reduce((a, b) => a + b, 0),
  };

  // Stream summary (kept in the solver so the Run Results panel stays a dumb renderer)
  const mixMW = (x) => {
    if (!Array.isArray(x) || x.length === 0) return NaN;
    let mw = 0;
    for (let k = 0; k < x.length; k++) {
      const xi = Number(x[k] ?? 0);
      const mwi = Number(components[k]?.MW ?? components[k]?.mw ?? NaN);
      if (Number.isFinite(xi) && Number.isFinite(mwi)) mw += xi * mwi;
    }
    return mw;
  };

  const mixRhoL = (x) => {
    // crude but stable: rhoL ~ 1000 * SG (component SG blended on liquid mole fraction)
    if (!Array.isArray(x) || x.length === 0) return NaN;
    let sg = 0;
    for (let k = 0; k < x.length; k++) {
      const xi = Number(x[k] ?? 0);
      const sgi = Number(components[k]?.SG ?? components[k]?.sg ?? NaN);
      if (Number.isFinite(xi) && Number.isFinite(sgi)) sg += xi * sgi;
    }
    return sg * 1000;
  };

  const streamSummary = [];
  // Distillate
  {
    const top = traysOut[N - 1];
    const comp = noCondenser ? (top?.y ?? top?.x) : top?.x;
    streamSummary.push({
      name: "Distillate",
      kgph: D_kgph,
      TempK: top?.T,
      PressurePa: top?.P,
      Vfrac: top?.V ?? (noCondenser ? 1 : 0),
      MW: mixMW(comp),
      rhoL_kgm3: mixRhoL(comp),
      tray: N,
    });
  }
  // Side draws
  for (let i = 0; i < N; i++) {
    const tr = traysOut[i];
    const draw = Number(
      tr?.sideDraw_kgph ?? tr?.DrawActual_kgph ?? tr?.drawActual ?? 0,
    );
    if (draw > 0) {
      const label =
        typeof drawLabels === "object" && drawLabels !== null
          ? drawLabels[i + 1] || drawLabels[i] || `Draw@${i + 1}`
          : `Draw@${i + 1}`;
      const x = tr?.x;
      streamSummary.push({
        name: label,
        kgph: draw,
        TempK: tr?.T,
        PressurePa: tr?.P,
        Vfrac: tr?.V ?? 0,
        MW: mixMW(x),
        rhoL_kgm3: mixRhoL(x),
        tray: i + 1,
      });
    }
  }
  // Bottoms
  {
    const bot = traysOut[0];
    const x = bot?.x;
    streamSummary.push({
      name: "Bottoms",
      kgph: B_kgph,
      TempK: bot?.T,
      PressurePa: bot?.P,
      Vfrac: bot?.V ?? 0,
      MW: mixMW(x),
      rhoL_kgm3: mixRhoL(x),
      tray: 1,
    });
  }

  return {
    trays: traysOut,
    streamSummary,
    feedTray,
    draws:
      drawLabels && Object.keys(drawLabels).length
        ? drawLabels
        : defaultDrawMap(),
    status: "OK",
    diagnostics,
    energy: {
      Qc_kW,
      Qr_kW,
      reflux_fraction,
      boilup_fraction,
      feedRate_kgph,

      // Boundary specification bookkeeping for the UI
      condenserSpec:
        condenserSpec == null || String(condenserSpec).trim() === ""
          ? "none"
          : String(condenserSpec),
      reboilerSpec:
        reboilerSpec == null || String(reboilerSpec).trim() === ""
          ? "none"
          : String(reboilerSpec),
      condenserType: String(condenserType || "total"),
      reboilerType: String(reboilerType || "partial"),
      specs: {
        condenser: {
          Tc_set_K,
          Qc_set_kW,
          Tc_calc_K: T_overhead_cold_K,
          Qc_calc_kW: Qc_kW,
          refluxRatio_set: refluxRatio,
          condenserType: String(condenserType || "total"),
          // IMPORTANT: compute ratios on a consistent basis.
          // L_ref_kgph uses the *internal traffic* scale, while D_kgph uses the
          // *product* scale. Dividing those can produce wildly wrong values.
          // Instead, compute the dimensionless reflux ratio using dimensionless
          // internal flows.
          refluxRatio_calc: L_ref / Math.max(1e-6, D_dim) || 0,
        },
        reboiler: {
          Treb_set_K,
          reboilerType: String(reboilerType || "partial"),
          Qr_set_kW: noReboiler ? 0 : clamp(Qr_kW_in, 0, 80000),
          Treb_calc_K: T_reboiler_hot_K,
          Qr_calc_kW: Qr_kW,
          boilupRatio_set: noReboiler ? 0 : reboilRatio,
          // Same basis issue as refluxRatio_calc; compute on dimensionless flows.
          boilupRatio_calc: V_boil / Math.max(1e-6, B_dim) || 0,
        },
      },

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

// Solve condenser outlet temperature Tc for a specified duty Qc.
// Uses a simple bracketed bisection on:
//   Q(T) = -mV*(hV_in - hL_out(T))
// Notes:
// - Qc is negative for heat removed.
// - If no bracket is found, falls back to the seed temperature.
function solveCondenserTcFromDuty({
  y,
  components,
  P,
  mV_in_kgps,
  hV_in,
  Qc_target_kW,
  Tseed,
  T_MIN,
  T_MAX,
}) {
  const m = Math.max(0, mV_in_kgps || 0);
  if (!Number.isFinite(m) || m < 1e-12) {
    return clamp(Tseed, T_MIN, T_MAX);
  }

  const Qtgt = clamp(Qc_target_kW, -80000, 0);
  const fQ = (T) => {
    const hL = hLiq(y, T, components, P);
    const Q = -m * (hV_in - hL);
    return Q - Qtgt;
  };

  let lo = clamp(T_MIN, T_MIN, T_MAX);
  let hi = clamp(Math.max(Tseed ?? lo + 1, lo + 1), T_MIN, T_MAX);
  let flo = fQ(lo);
  let fhi = fQ(hi);

  // Try to find a bracket by expanding hi.
  if (!(flo === 0 || fhi === 0) && flo * fhi > 0) {
    hi = T_MAX;
    fhi = fQ(hi);
  }

  if (!(flo === 0 || fhi === 0) && flo * fhi > 0) {
    // No bracket: fall back to seed.
    return clamp(Tseed, T_MIN, T_MAX);
  }

  // Bisection
  let a = lo,
    b = hi,
    fa = flo,
    fb = fhi;
  for (let k = 0; k < 35; k++) {
    const mid = 0.5 * (a + b);
    const fm = fQ(mid);
    if (!Number.isFinite(fm)) break;
    if (Math.abs(fm) < 1e-4) return clamp(mid, T_MIN, T_MAX);
    if (fa * fm <= 0) {
      b = mid;
      fb = fm;
    } else {
      a = mid;
      fa = fm;
    }
  }
  return clamp(0.5 * (a + b), T_MIN, T_MAX);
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
  const P = new Array(N);
  for (let i = 0; i < N; ++i) P[i] = Ptop + (N - 1 - i) * Pdrop;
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
