import React, { useMemo, useState } from "react";

/**
 * RunResultsPanel
 *
 * Shows:
 *  - Tray Profile table (per-tray T, P, Vfrac, L/V kgph, draw target/actual, Kmin/Kmax, Htarget/Hcalc, dH)
 *  - Stream Summary table (derived from drawConfig + tray.sideDraw_kgph)
 *
 * This panel is intentionally "data-only": the parent should wrap it in a card to match the UI chrome.
 */
export default function RunResultsPanel({
  result,
  drawLabels = [],
  drawConfig = [],
  feedRateKgph,
}) {
  const [tab, setTab] = useState("tray");

  const trays = result?.trays || [];
  const nTrays = trays.length || (result?.energy?.trays ?? 0);

  const feedKgph =
    typeof result?.energy?.feedRate_kgph === "number" &&
    result.energy.feedRate_kgph > 0
      ? result.energy.feedRate_kgph
      : typeof feedRateKgph === "number"
      ? feedRateKgph
      : 0;

  const drawLabelByTray = useMemo(() => {
    const map = {};
    // drawLabels can be an array like [{tray: 8, label: "HGO"}] OR an object map already
    if (Array.isArray(drawLabels)) {
      drawLabels.forEach((d) => {
        if (d && typeof d.tray === "number")
          map[d.tray] = d.label || `Draw@${d.tray}`;
      });
    } else if (drawLabels && typeof drawLabels === "object") {
      Object.keys(drawLabels).forEach((k) => {
        map[Number(k)] = drawLabels[k];
      });
    }
    return map;
  }, [drawLabels]);

  const drawTargetByTray = useMemo(() => {
    const map = {};
    if (!Array.isArray(drawConfig)) return map;
    drawConfig.forEach((d) => {
      const tray = Number(d?.tray);
      const pct = Number(d?.pct);
      if (!Number.isFinite(tray) || tray <= 0) return;
      if (!Number.isFinite(pct)) return;
      if (feedKgph > 0) map[tray] = (pct / 100.0) * feedKgph;
      else map[tray] = 0;
      // If config includes explicit kgph, prefer it
      if (Number.isFinite(d?.kgph)) map[tray] = Number(d.kgph);
    });
    return map;
  }, [drawConfig, feedKgph]);

  const fmt = (v, digits = 3) => {
    // Keep blanks blank (avoid Number("") -> 0)
    if (v === "" || v === null || v === undefined) return "";
    const x = Number(v);
    if (Number.isNaN(x)) return "nan";
    if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
    // keep scientific for very small/large
    if (Math.abs(x) !== 0 && (Math.abs(x) < 1e-3 || Math.abs(x) >= 1e6))
      return x.toExponential(4);
    return x.toFixed(digits);
  };

  const fmtDash = (v, digits = 3) => {
    const s = fmt(v, digits);
    return s === "" ? "-" : s;
  };

  const trayRows = useMemo(() => {
    return trays.map((t, i) => {
      const tray = t?.trayIndex ?? i + 1;

      const T = t?.T_K ?? t?.T ?? t?.tempK;
      const P = t?.P_Pa ?? t?.P ?? t?.pressurePa;

      const Vfrac =
        t?.V ??
        t?.vfrac ??
        (typeof t?.m_vap_up_kgph === "number" &&
        typeof t?.m_liq_dn_kgph === "number"
          ? t.m_vap_up_kgph / Math.max(1e-12, t.m_vap_up_kgph + t.m_liq_dn_kgph)
          : undefined);

      const L = t?.m_liq_dn_kgph ?? t?.L_kgph ?? t?.L;
      const V = t?.m_vap_up_kgph ?? t?.V_kgph ?? t?.V;

      const drawActual = t?.sideDraw_kgph ?? t?.drawActual_kgph ?? 0;
      const drawTarget = drawTargetByTray[tray] ?? t?.drawTarget_kgph ?? 0;

      // Optional properties used by Stream Summary
      const MW = t?.MW ?? t?.mw ?? t?.MW_mix ?? t?.mw_mix;
      const rhoL_kgm3 = t?.rhoL_kgm3 ?? t?.rhoL ?? t?.rhoL_mix;

      const kmin = t?.Kmin;
      const kmax = t?.Kmax;
      const Ht = t?.Htarget;
      const Hc = t?.Hcalc;
      const dH = t?.dH;

      return {
        tray,
        T,
        P,
        Vfrac,
        L,
        V,
        MW,
        rhoL_kgm3,
        drawTarget,
        drawActual,
        kmin,
        kmax,
        Ht,
        Hc,
        dH,
      };
    });
  }, [trays, drawTargetByTray]);

  const streamRows = useMemo(() => {
  // Build Stream Summary from:
  //  1) Any existing result.streamSummary (usually includes Distillate/Bottoms)
  //  2) Mid-column draws derived from drawConfig and/or trayRows drawActual values
  //
  // We *merge* these so mid draws never disappear even if streamSummary only contains boundary streams.
  const base = Array.isArray(result?.streamSummary) ? result.streamSummary : [];

  // Index trayRows by tray number
  const trayByIdx = {};
  trayRows.forEach((r) => (trayByIdx[r.tray] = r));

  // Build derived rows for configured draws (preferred) or any non-zero actual draws (fallback)
  const derived = [];
  const cfg = Array.isArray(drawConfig) ? drawConfig : [];

  if (cfg.length) {
    cfg.forEach((d) => {
      const tray = Number(d?.tray);
      if (!Number.isFinite(tray) || tray <= 0) return;

      const label = d?.name || drawLabelByTray[tray] || `Draw@${tray}`;
      const tr = trayByIdx[tray];

      derived.push({
        name: label,
        kgph: tr?.drawActual ?? 0,
        TempK: tr?.T ?? "",
        PressurePa: tr?.P ?? "",
        Vfrac: tr?.Vfrac ?? "",
        MW: tr?.MW ?? "",
        rhoL_kgm3: tr?.rhoL_kgm3 ?? "",
        tray,
      });
    });
  } else {
    // Fallback: list any trays with non-zero sideDraw_kgph / drawActual
    trayRows.forEach((tr) => {
      if ((tr.drawActual ?? 0) > 0) {
        derived.push({
          name: drawLabelByTray[tr.tray] || `Draw@${tr.tray}`,
          kgph: tr.drawActual,
          TempK: tr.T ?? "",
          PressurePa: tr.P ?? "",
          Vfrac: tr.Vfrac ?? "",
          MW: tr.MW ?? "",
          rhoL_kgm3: tr.rhoL_kgm3 ?? "",
          tray: tr.tray,
        });
      }
    });
  }

  // Normalize base rows (ensure tray is present when possible)
  const normalizedBase = base.map((s) => {
    const tray =
      Number.isFinite(Number(s?.tray)) ? Number(s.tray) :
      Number.isFinite(Number(s?.Tray)) ? Number(s.Tray) :
      undefined;

    // Preserve existing naming fields
    return {
      ...s,
      tray,
      name: s?.name ?? s?.Stream ?? s?.stream ?? s?.label ?? "Stream",
    };
  });

  // Merge (prefer base for boundary streams, then add derived mid draws missing from base)
  const out = [];

  // Enrich any row that has a tray number with tray-level properties (TempK/P/Vfrac/MW/rhoL)
  const enrichRow = (row) => {
    const tray = Number.isFinite(Number(row?.tray)) ? Number(row.tray) : null;
    if (tray === null) return row;
    const tr = trayByIdx[tray];
    if (!tr) return row;
    const outRow = { ...row };
    // Fill only when missing/blank/not-finite
    if (outRow.TempK === undefined || outRow.TempK === null || outRow.TempK === "") outRow.TempK = tr.T ?? "";
    if (outRow.PressurePa === undefined || outRow.PressurePa === null || outRow.PressurePa === "") outRow.PressurePa = tr.P ?? "";
    if (!Number.isFinite(Number(outRow.Vfrac))) outRow.Vfrac = tr.Vfrac ?? "";
    if (!Number.isFinite(Number(outRow.MW))) outRow.MW = tr.MW ?? "";
    if (!Number.isFinite(Number(outRow.rhoL_kgm3))) outRow.rhoL_kgm3 = tr.rhoL_kgm3 ?? "";
    return outRow;
  };

  const seenByTray = new Set();
  const seenByName = new Set();

  const add = (row) => {
    row = enrichRow(row);
    const tray = Number.isFinite(Number(row?.tray)) ? Number(row.tray) : null;
    const name = (row?.name ?? row?.Stream ?? "").toString();
    if (tray !== null) {
      if (seenByTray.has(tray)) return;
      seenByTray.add(tray);
    }
    if (name) {
      // Avoid exact duplicate names (helpful if tray is absent)
      if (seenByName.has(name) && tray === null) return;
      seenByName.add(name);
    }
    out.push(row);
  };

  normalizedBase.forEach(add);
  derived.forEach(add);

  // If we still have nothing, return empty list
  if (!out.length) return [];

  // Sort by tray (top-to-bottom) when tray numbers are available
  out.sort((a, b) => {
    const ta = Number.isFinite(Number(a?.tray)) ? Number(a.tray) : null;
    const tb = Number.isFinite(Number(b?.tray)) ? Number(b.tray) : null;
    if (ta === null && tb === null) return 0;
    if (ta === null) return 1;
    if (tb === null) return -1;
    return tb - ta; // higher tray first (top-to-bottom)
  });

  return out;
}, [result, drawConfig, trayRows, drawLabelByTray]);

  const csvText = useMemo(() => {
    if (tab === "tray") {
      const header =
        "Tray,TempK,PressurePa,Vfrac,L_kgph,V_kgph,DrawTarget_kgph,DrawActual_kgph,Kmin,Kmax,Htarget,Hcalc,dH";
      const lines = trayRows.map((r) =>
        [
          r.tray,
          fmt(r.T, 3),
          fmt(r.P, 0),
          fmt(r.Vfrac, 6),
          fmt(r.L, 6),
          fmt(r.V, 6),
          fmt(r.drawTarget, 6),
          fmt(r.drawActual, 6),
          fmt(r.kmin, 6),
          fmt(r.kmax, 6),
          fmt(r.Ht, 6),
          fmt(r.Hc, 6),
          fmt(r.dH, 6),
        ].join(",")
      );
      return [header, ...lines].join("\n");
    }

    const header = "Stream,kgph,TempK,PressurePa,Vfrac,MW,rhoL_kgm3";
    const lines = streamRows.map((s) =>
      [
        s.name ?? s.Stream ?? "Stream",
        fmt(s.kgph ?? s.kgph_kgph ?? s.flow_kgph, 6),
        fmt(s.TempK ?? s.tempK, 3),
        fmt(s.PressurePa ?? s.pressurePa, 0),
        fmt(s.Vfrac ?? s.vfrac, 6),
        fmt(s.MW ?? s.mw, 3),
        fmt(s.rhoL_kgm3 ?? s.rhoL, 3),
      ].join(",")
    );
    return [header, ...lines].join("\n");
  }, [tab, trayRows, streamRows]);

  const copyCsv = async () => {
    try {
      await navigator.clipboard.writeText(csvText);
    } catch (e) {
      // ignore if clipboard blocked; user can select manually
      console.warn("Clipboard write failed", e);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <button
          className={"btn btn-small" + (tab === "tray" ? " active" : "")}
          style={
            tab === "tray"
              ? {
                  filter: "brightness(1.12)",
                  boxShadow: "0 0 0 2px rgba(120,180,255,0.55) inset",
                }
              : undefined
          }
          onClick={() => setTab("tray")}
          type="button"
        >
          Tray Profile
        </button>
        <button
          className={"btn btn-small" + (tab === "stream" ? " active" : "")}
          style={
            tab === "stream"
              ? {
                  filter: "brightness(1.12)",
                  boxShadow: "0 0 0 2px rgba(120,180,255,0.55) inset",
                }
              : undefined
          }
          onClick={() => setTab("stream")}
          type="button"
        >
          Stream Summary
        </button>

        <div style={{ flex: 1 }} />

        <button
          className="btn btn-small"
          onClick={copyCsv}
          type="button"
          title="Copy table as CSV"
        >
          Copy CSV
        </button>
      </div>

      <div
        style={{
          overflow: "auto",
          maxHeight: 360,
          borderRadius: 8,
          border: "1px solid rgba(255,255,255,0.08)",
          background: "var(--panel)",
        }}
      >
        {tab === "tray" ? (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {[
                  "Tray",
                  "TempK",
                  "PressurePa",
                  "Vfrac",
                  "L_kgph",
                  "V_kgph",
                  "DrawTarget_kgph",
                  "DrawActual_kgph",
                  "Kmin",
                  "Kmax",
                  "Htarget",
                  "Hcalc",
                  "dH",
                ].map((h) => (
                  <th
                    key={h}
                    style={{
                      textAlign: "left",
                      padding: "6px 8px",
                      fontSize: 12,
                      position: "sticky",
                      top: 0,
                      zIndex: 5,
                      background: "var(--panel)", // ✅ opaque so rows don't show through
                      borderBottom: "1px solid rgba(255,255,255,0.10)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {trayRows.map((r) => (
                <tr key={r.tray}>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>{r.tray}</td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.T, 3)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.P, 0)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.Vfrac, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.L, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.V, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.drawTarget, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.drawActual, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.kmin, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.kmax, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.Ht, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.Hc, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(r.dH, 6)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {[
                  "Stream",
                  "kgph",
                  "TempK",
                  "PressurePa",
                  "Vfrac",
                  "MW",
                  "rhoL_kgm3",
                ].map((h) => (
                  <th
                    key={h}
                    style={{
                      textAlign: "left",
                      padding: "6px 8px",
                      fontSize: 12,
                      position: "sticky",
                      top: 0,
                      zIndex: 5,
                      background: "var(--panel)",
                      borderBottom: "1px solid rgba(255,255,255,0.10)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {streamRows.map((s, idx) => (
                <tr key={idx}>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {s.name ?? s.Stream ?? `Stream ${idx + 1}`}
                    {s.tray ? (
                      <span style={{ opacity: 0.7 }}>
                        {"  "} (Tray {s.tray})
                      </span>
                    ) : null}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.kgph ?? s.kgph_kgph ?? s.flow_kgph, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.TempK ?? s.tempK, 3)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.PressurePa ?? s.pressurePa, 0)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.Vfrac ?? s.vfrac, 6)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.MW ?? s.mw, 3)}
                  </td>
                  <td style={{ padding: "6px 8px", fontSize: 12 }}>
                    {fmt(s.rhoL_kgm3 ?? s.rhoL, 3)}
                  </td>
                </tr>
              ))}
              {!streamRows.length ? (
                <tr>
                  <td
                    style={{ padding: "10px 8px", fontSize: 12, opacity: 0.75 }}
                    colSpan={7}
                  >
                    No stream summary available for this run.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        )}
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          marginBottom: 12,
        }}
      ></div>
    </div>
  );
}
