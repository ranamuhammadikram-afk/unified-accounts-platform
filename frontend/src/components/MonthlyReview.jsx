import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import jsPDF from "jspdf";
import "jspdf-autotable";
import { api } from "../api";
import { Icon } from "./ui.jsx";
import { fmt, niceMonth } from "../format.js";
import { pdfHeader, pdfSectionTitle, pdfFooter, tableStyle } from "../pdfBrand.js";

// Owner review: a month, week or day compared with the one before, a short summary on top, the full
// explanation folded below, and a trend. The analysis itself is done by the server (/api/reports/insights).

const PERIODS = [
  ["month", "Month"],
  ["week", "Week"],
  ["day", "Day"],
];

/** One summary figure: value now, value before, and the change (arrow + %, red when unfavourable). */
function SummaryFigure({ label, cur, prev, good, currency }) {
  const diff = (cur || 0) - (prev || 0);
  const p = pct(cur || 0, prev || 0);
  const flat = Math.abs(diff) < 0.005;
  const bad = !flat && Math.sign(diff) !== good;
  return (
    <div className="sum-fig">
      <div className="sum-label">{label}</div>
      <div className={`sum-value${cur < 0 ? " neg" : ""}`}>
        <small>{currency}</small> {fmt(cur)}
      </div>
      <div className={`sum-change${bad ? " bad" : flat ? "" : " good"}`}>
        {flat ? (
          "No change"
        ) : (
          <>
            {diff > 0 ? "▲" : "▼"} <span className="chg-amt">{signed(diff)} </span>
            {p !== null ? <span className="chg-pct">({pctStr(p)})</span> : null}
          </>
        )}
      </div>
      <div className="sum-prev">was {fmt(prev)}</div>
    </div>
  );
}

const CATEGORY_LABEL = {
  supplies: "Supplies",
  utilities: "Utilities",
  maintenance: "Maintenance",
  transport: "Transport",
  marketing: "Marketing",
  other: "Other",
};

function monthLabel(ym, withYear = true) {
  const s = niceMonth(ym); // "November 2026"
  return withYear ? s : s.split(" ")[0];
}

function pct(cur, prev) {
  if (!prev) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}

function pctStr(p) {
  if (p === null || p === undefined || !Number.isFinite(p)) return "—";
  const r = Math.abs(p) >= 10 ? Math.round(p) : Math.round(p * 10) / 10;
  return `${r > 0 ? "+" : ""}${r}%`;
}

function signed(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  if (v === 0) return "0.00";
  return `${v > 0 ? "+" : "−"}${fmt(Math.abs(v))}`;
}

const ratio = (part, whole) => (whole > 0 ? (part / whole) * 100 : null);
const pctPlain = (v) => (v === null || v === undefined ? "—" : `${Math.round(v * 10) / 10}%`);

/** Rows of the comparison table. `good` = which direction is favourable (1 up is good, -1 down is good). */
function comparisonRows(cur, prev, ly, short, netName) {
  const rows = [
    { label: "Sales", key: "sales", good: 1, strong: true },
    { label: "Cash", key: "salesCash", good: 1, sub: true },
    { label: "Card", key: "salesCard", good: 1, sub: true },
    { label: "Purchases & expenses", key: "expense", good: -1, strong: true },
  ];
  for (const c of Object.keys(CATEGORY_LABEL)) {
    const a = cur.expenseByCategory?.[c] || 0;
    const b = prev.expenseByCategory?.[c] || 0;
    const z = ly?.expenseByCategory?.[c] || 0;
    if (a || b || z) rows.push({ label: CATEGORY_LABEL[c], get: (m) => m?.expenseByCategory?.[c] || 0, good: -1, sub: true });
  }
  if (!short) {
    rows.push(
      { label: "Fixed costs", key: "fixedCost", good: -1, strong: true },
      { label: "Salaries", key: "salary", good: -1, strong: true },
      { label: "Total costs", key: "outflow", good: -1 }
    );
  }
  rows.push(
    { label: netName || "Net income", key: "net", good: 1, strong: true, net: true },
    { label: short ? "Margin after purchases" : "Net margin", get: (m) => m?.margin, good: 1, kind: "pct" },
    { label: "Purchases as % of sales", get: (m) => m?.purchaseRatio, good: -1, kind: "pct" }
  );
  if (short !== "day") {
    rows.push(
      { label: "Days with sales", get: (m) => m?.salesDays, good: 1, kind: "count" },
      { label: "Average sales per day", get: (m) => m?.avgDailySales, good: 1 }
    );
  }
  return rows.map((r) => {
    const get = r.get || ((m) => (m ? m[r.key] : null));
    const a = get(cur);
    const b = get(prev);
    const z = ly ? get(ly) : null;
    const diff = a !== null && a !== undefined && b !== null && b !== undefined ? a - b : null;
    const bad = diff !== null && Math.abs(diff) > 0.004 && Math.sign(diff) !== r.good;
    return { ...r, a, b, z, diff, bad };
  });
}

function show(v, kind) {
  if (v === null || v === undefined) return "—";
  if (kind === "pct") return pctPlain(v);
  if (kind === "count") return String(v);
  return fmt(v);
}

function showDiff(row) {
  if (row.diff === null) return "—";
  if (row.kind === "pct") return `${row.diff > 0 ? "+" : row.diff < 0 ? "−" : ""}${Math.abs(Math.round(row.diff * 10) / 10)} pts`;
  if (row.kind === "count") return `${row.diff > 0 ? "+" : ""}${row.diff}`;
  return signed(row.diff);
}

/** 12-month net income columns. Blue = profit, red = loss (validated pair); position shows the sign too. */
function TrendChart({ trend, selected, onSelect, currency, netName, title }) {
  const wrap = useRef(null);
  const [width, setWidth] = useState(640);
  const [tip, setTip] = useState(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const H = 220;
  const pad = { top: 18, right: 8, bottom: 30, left: 52 };
  const nets = trend.map((t) => t.net);
  let max = Math.max(0, ...nets);
  let min = Math.min(0, ...nets);
  if (max === min) max = 1;
  // clean ticks
  const span = max - min;
  const rough = span / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rough || 1)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough) || 10 * mag;
  max = Math.ceil(max / step) * step;
  min = Math.floor(min / step) * step;
  const ticks = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.round(v));
  const plotW = width - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const y = (v) => pad.top + ((max - v) / (max - min)) * plotH;
  const band = plotW / trend.length;
  const barW = Math.min(24, band - 6);
  // Show as many axis labels as fit without overlapping (always the last and the selected one).
  const longest = Math.max(...trend.map((t) => String(t.tick || "").length), 1);
  const labelEvery = Math.max(1, Math.ceil((longest * 6.4 + 8) / band));
  const tickText = (v) => (Math.abs(max) >= 10000 || Math.abs(min) >= 10000 ? `${Math.round(v / 1000)}K` : fmt(v).replace(/\.00$/, ""));

  return (
    <div className="trend-chart" ref={wrap}>
      <svg width={width} height={H} role="img" aria-label={title}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className={t === 0 ? "axis-zero" : "grid"} />
            <text x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="tick">
              {tickText(t)}
            </text>
          </g>
        ))}
        {trend.map((t, i) => {
          const cx = pad.left + band * i + band / 2;
          const top = y(Math.max(0, t.net));
          const h = Math.max(1, Math.abs(y(t.net) - y(0)));
          const r = Math.min(4, h, barW / 2);
          const x0 = cx - barW / 2;
          const x1 = cx + barW / 2;
          // 4px rounded data end, square at the zero baseline
          const d =
            t.net >= 0
              ? `M${x0},${top + h} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + r} V${top + h} Z`
              : `M${x0},${y(0)} V${y(0) + h - r} Q${x0},${y(0) + h} ${x0 + r},${y(0) + h} H${x1 - r} Q${x1},${y(0) + h} ${x1},${y(0) + h - r} V${y(0)} Z`;
          const isSel = t.key === selected;
          return (
            <g
              key={t.key}
              className={`bar-group${isSel ? " sel" : ""}`}
              onMouseEnter={() => setTip({ i, t })}
              onMouseLeave={() => setTip(null)}
              onClick={() => onSelect(t.key)}
            >
              <rect x={pad.left + band * i} y={pad.top} width={band} height={plotH} className="hit" />
              <path d={d} className={`bar ${t.net >= 0 ? "pos" : "neg"}${t.partial ? " partial" : ""}`} />
              {(isSel || (trend.length - 1 - i) % labelEvery === 0) && (
                <text x={cx} y={H - 10} textAnchor="middle" className={`xlabel${isSel ? " sel" : ""}`}>
                  {t.tick}
                </text>
              )}
              {isSel && (
                <text x={cx} y={t.net >= 0 ? top - 6 : y(0) + h + 13} textAnchor="middle" className="vlabel">
                  {tickText(t.net)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {tip && (
        <div
          className="chart-tip"
          style={{ left: Math.min(width - 190, Math.max(0, pad.left + band * tip.i + band / 2 - 95)), top: 4 }}
          role="status"
        >
          <strong>
            {tip.t.label}
            {tip.t.partial && !/so far/.test(tip.t.label) ? " (so far)" : ""}
          </strong>
          <div>
            <span>Sales</span>
            <span>{fmt(tip.t.sales)}</span>
          </div>
          <div>
            <span>{netName === "Net income" ? "Costs" : "Purchases"}</span>
            <span>{fmt(tip.t.outflow)}</span>
          </div>
          <div className="net">
            <span>{netName === "Net income" ? `Net ${tip.t.net < 0 ? "loss" : "income"}` : netName}</span>
            <span>
              {currency} {fmt(tip.t.net)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function MonthlyReview({ onDefaultLoaded }) {
  const [period, setPeriod] = useState("month");
  const [month, setMonth] = useState(""); // "" = server default (last completed month)
  const [weekEnd, setWeekEnd] = useState(""); // "" = server default (ending yesterday)
  const [day, setDay] = useState(""); // "" = server default (yesterday)
  const [scope, setScope] = useState("all");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [openFull, setOpenFull] = useState(false);
  const firstLoad = useRef(true);

  const query =
    period === "month"
      ? month
        ? `?month=${month}`
        : ""
      : period === "week"
      ? `?period=week${weekEnd ? `&end=${weekEnd}` : ""}`
      : `?period=day${day ? `&date=${day}` : ""}`;

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api.get(`/api/reports/insights${query}`);
      setData(res);
      if (firstLoad.current) {
        firstLoad.current = false;
        onDefaultLoaded && onDefaultLoaded(res);
      }
    } catch (e) {
      setError(e.message || "Could not load the review.");
    } finally {
      setLoading(false);
    }
  }, [query, onDefaultLoaded]);

  useEffect(() => {
    load();
  }, [load]);

  const biz = data && scope !== "all" ? data.businesses.find((b) => String(b.id) === String(scope)) : null;
  const view = data ? biz || data.total : null;
  const currency = biz ? biz.currency : data?.currency || "";
  const trend = useMemo(() => {
    if (!data) return [];
    if (!biz) return data.trend;
    return data.trend.map((t) => ({ ...t, ...(t.byBusiness[biz.id] || { sales: 0, outflow: 0, net: 0 }) }));
  }, [data, biz]);

  if (error && !data) return <div className="error-msg">{error}</div>;
  if (!data) return <div className="card empty">Loading the review…</div>;

  const a = view.analysis;
  const cur = view.current;
  const prev = view.previous;
  const ly = view.lastYear;
  const short = data.period === "month" ? false : data.period;
  const netName = data.netName || "Net income";
  const rows = comparisonRows(cur, prev, ly, short, netName);
  const curHead = data.heads.cur;
  const prevHead = data.heads.prev;
  const lyHead = data.heads.ly;
  const scopeName = biz ? biz.name : "All businesses";
  const compareLine = data.compareLine;
  const warnCount = a.checks.filter((c) => c.level === "warn").length;
  const trendTitle =
    data.period === "month" ? "Net income, last 12 months" : data.period === "week" ? `${netName}, last 12 weeks` : `${netName}, last 14 days`;
  const sectionTitle = data.period === "month" ? "Monthly review" : data.period === "week" ? "Weekly review" : "Daily review";
  const selectKey = (k) => {
    if (data.period === "month") setMonth(k);
    else if (data.period === "week") setWeekEnd(k);
    else setDay(k);
  };

  function exportPdf() {
    // jsPDF's built-in fonts have no "−" (minus sign) or arrow glyphs, so use plain characters in the PDF.
    const P = (t) => String(t).replace(/−/g, "-").replace(/▲/g, "+").replace(/▼/g, "-");
    const doc = new jsPDF();
    let yPos = pdfHeader(doc, `${sectionTitle} — ${scopeName}`, compareLine);
    const W = doc.internal.pageSize.getWidth() - 28;
    const para = (text, size = 10, style = "normal", gap = 2) => {
      doc.setFont("helvetica", style);
      doc.setFontSize(size);
      const lines = doc.splitTextToSize(P(text), W);
      if (yPos + lines.length * size * 0.45 > 280) {
        doc.addPage();
        yPos = 20;
      }
      doc.text(lines, 14, yPos);
      yPos += lines.length * size * 0.45 + gap;
    };
    para(a.headline, 11.5, "bold", 1.5);
    if (a.summary) para(a.summary, 10, "normal", 4);
    if (a.reasons.length) {
      yPos = pdfSectionTitle(doc, "In short", yPos + 2) + 2;
      a.reasons.slice(0, 3).forEach((r) => para(`- ${r.short}`, 9.5, "normal", 1.6));
      yPos = pdfSectionTitle(doc, "Why it changed", yPos + 3) + 2;
      a.reasons.forEach((r, i) => para(`${i + 1}. ${r.text}  (Effect: ${signed(r.impact)})`, 9.5, "normal", 1.8));
    }
    if (a.checks.length) {
      yPos = pdfSectionTitle(doc, "Points to check", yPos + 3) + 2;
      a.checks.forEach((c) => para(`${c.level === "warn" ? "!" : "-"} ${c.text}`, 9.5, "normal", 1.8));
    }
    yPos = pdfSectionTitle(doc, `Comparison (${currency || "amounts"})`, yPos + 4);
    const head = ["", curHead, prevHead, "Change", "%"].concat(ly ? [lyHead] : []);
    doc.autoTable({
      ...tableStyle({ columnStyles: { 1: { halign: "right" }, 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" }, 5: { halign: "right" } } }),
      startY: yPos + 2,
      head: [head],
      body: rows.map((r) =>
        [(r.sub ? "   " : "") + r.label, show(r.a, r.kind), show(r.b, r.kind), showDiff(r), r.kind ? "" : pctStr(pct(r.a, r.b))]
          .concat(ly ? [show(r.z, r.kind)] : [])
          .map(P)
      ),
      didParseCell: (d) => {
        if (d.section === "head" && d.column.index > 0) d.cell.styles.halign = "right";
        if (d.section === "body" && rows[d.row.index] && rows[d.row.index].strong) d.cell.styles.fontStyle = "bold";
      },
    });
    yPos = doc.lastAutoTable.finalY + 8;
    if (yPos > 230) {
      doc.addPage();
      yPos = 20;
    }
    yPos = pdfSectionTitle(doc, trendTitle, yPos);
    doc.autoTable({
      ...tableStyle({ columnStyles: { 1: { halign: "right" }, 2: { halign: "right" }, 3: { halign: "right" }, 4: { halign: "right" } } }),
      startY: yPos + 2,
      head: [[data.period === "month" ? "Month" : data.period === "week" ? "Week" : "Day", "Sales", short ? "Purchases" : "Costs", short ? "Sales less purch." : "Net", "Margin"]],
      body: trend.map((t) =>
        [`${t.label}${t.partial && !/so far/.test(t.label) ? " (so far)" : ""}`, fmt(t.sales), fmt(t.outflow), fmt(t.net), t.sales ? `${Math.round((t.net / t.sales) * 1000) / 10}%` : "—"].map(P)
      ),
    });
    pdfFooter(doc);
    doc.save(`${data.period}-review-${data.key}${biz ? `-${biz.slug}` : ""}.pdf`);
  }

  return (
    <section className="section" id="monthly-review">
      <div className="section-head">
        <h2 className="section-title">{sectionTitle}</h2>
        <div className="review-controls">
          <div className="segmented period-switch" role="radiogroup" aria-label="Compare by">
            {PERIODS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={period === value}
                className={period === value ? "on" : ""}
                onClick={() => setPeriod(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {period === "month" && (
            <select aria-label="Month" value={month || data.month || ""} onChange={(e) => setMonth(e.target.value)}>
              {data.months.map((m) => (
                <option key={m} value={m}>
                  {monthLabel(m)}
                  {m === data.today.slice(0, 7) ? " (in progress)" : ""}
                </option>
              ))}
            </select>
          )}
          {period === "week" && (
            <label className="date-pick">
              <span>Week ending</span>
              <input type="date" max={data.today} value={weekEnd || (data.period === "week" ? data.key : data.yesterday)} onChange={(e) => setWeekEnd(e.target.value)} />
            </label>
          )}
          {period === "day" && (
            <label className="date-pick">
              <span>Day</span>
              <input type="date" max={data.today} value={day || (data.period === "day" ? data.key : data.yesterday)} onChange={(e) => setDay(e.target.value)} />
            </label>
          )}
          <select aria-label="Business" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="all">All businesses</option>
            {data.businesses.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <button className="btn secondary small" type="button" onClick={exportPdf}>
            <Icon name="download" /> Review PDF
          </button>
        </div>
      </div>
      {error && <div className="error-msg">{error}</div>}

      <div className={`card review-card${loading ? " loading" : ""}`}>
        <div className="review-eyebrow">
          {scopeName} · {compareLine}
        </div>

        <div className="sum-figs">
          <SummaryFigure label="Sales" cur={cur.sales} prev={prev.sales} good={1} currency={currency} />
          <SummaryFigure label={short ? "Purchases" : "Total costs"} cur={cur.outflow} prev={prev.outflow} good={-1} currency={currency} />
          <SummaryFigure label={netName} cur={cur.net} prev={prev.net} good={1} currency={currency} />
        </div>

        <p className={`review-headline tone-${a.tone}`}>{a.headline}</p>
        {a.summary && <p className="review-summary">{a.summary}</p>}

        {a.reasons.length > 0 && (
          <ul className="short-reasons">
            {a.reasons.slice(0, 3).map((r) => (
              <li key={r.key}>
                <span>{r.short}</span>
                <span className={`reason-effect${r.impact < 0 ? " neg" : ""}`}>{signed(r.impact)}</span>
              </li>
            ))}
          </ul>
        )}

        {(a.reasons.length > 0 || a.checks.length > 0) && (
          <details className="full-explain" open={openFull} onToggle={(e) => setOpenFull(e.currentTarget.open)}>
            <summary>
              {openFull ? "Hide full explanation" : "Show full explanation"}
              {warnCount > 0 && (
                <span className="warn-count">
                  <Icon name="alert" width="14" height="14" /> {warnCount} {warnCount === 1 ? "point needs" : "points need"} attention
                </span>
              )}
            </summary>

            {a.reasons.length > 0 && (
              <>
                <h3>Why it changed</h3>
                <ol className="reason-list">
                  {a.reasons.map((r) => (
                    <li key={r.key}>
                      <span className="reason-text">{r.text}</span>
                      <span className="reason-effect" title={`Effect on ${netName.toLowerCase()}`}>
                        <small>Effect</small>
                        <span className={r.impact < 0 ? "neg" : ""}>{signed(r.impact)}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            )}

            {a.checks.length > 0 && (
              <>
                <h3>Points to check</h3>
                <ul className="check-list">
                  {a.checks.map((c, i) => (
                    <li key={i} className={c.level}>
                      <span className="check-mark" aria-hidden="true">
                        {c.level === "warn" ? <Icon name="alert" width="15" height="15" /> : <span className="dot-i">i</span>}
                      </span>
                      <span>
                        <span className="sr-only">{c.level === "warn" ? "Attention: " : "Note: "}</span>
                        {c.text}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </details>
        )}
      </div>

      <div className="review-grid">
        <div className="card flush">
          <div className="card-pad review-sub-head">
            <h3>Comparison</h3>
            <span className="section-note">{currency}</span>
          </div>
          <div className="table-wrap">
            <table className="compare-table">
              <thead>
                <tr>
                  <th></th>
                  <th className="num">{curHead}</th>
                  <th className="num">{prevHead}</th>
                  <th className="num">Change</th>
                  <th className="num">%</th>
                  {ly && <th className="num">{lyHead}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.label} className={`${r.sub ? "sub" : ""}${r.net ? " net-row" : ""}${r.strong ? " strong-row" : ""}`}>
                    <td>{r.label}</td>
                    <td className="num">{show(r.a, r.kind)}</td>
                    <td className="num">{show(r.b, r.kind)}</td>
                    <td className={`num${r.bad ? " neg" : ""}`}>{showDiff(r)}</td>
                    <td className={`num${r.bad ? " neg" : ""}`}>{r.kind ? "" : pctStr(pct(r.a, r.b))}</td>
                    {ly && <td className="num">{show(r.z, r.kind)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-pad hint" style={{ marginTop: 0 }}>
            Changes shown in red are unfavourable (sales or income down, costs up).
            {short ? " Rent and salaries are monthly, so week and day reviews leave them out." : ""}
          </div>
        </div>

        <div className="card">
          <div className="review-sub-head">
            <h3>{trendTitle}</h3>
            <button className="link" type="button" onClick={() => setShowTable(!showTable)}>
              {showTable ? "Show chart" : "Show as table"}
            </button>
          </div>
          {showTable ? (
            <div className="table-wrap">
              <table className="compare-table">
                <thead>
                  <tr>
                    <th>{data.period === "month" ? "Month" : data.period === "week" ? "Week" : "Day"}</th>
                    <th className="num">Sales</th>
                    <th className="num">{short ? "Purchases" : "Costs"}</th>
                    <th className="num">{short ? "Less purch." : "Net"}</th>
                    <th className="num">Margin</th>
                  </tr>
                </thead>
                <tbody>
                  {trend.map((t) => (
                    <tr key={t.key} className={t.key === data.key ? "strong-row" : ""}>
                      <td>
                        {t.label}
                        {t.partial && !/so far/.test(t.label) ? " (so far)" : ""}
                      </td>
                      <td className="num">{fmt(t.sales)}</td>
                      <td className="num">{fmt(t.outflow)}</td>
                      <td className={`num${t.net < 0 ? " neg" : ""}`}>{fmt(t.net)}</td>
                      <td className="num">{t.sales ? pctPlain((t.net / t.sales) * 100) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <>
              <TrendChart trend={trend} selected={data.key} onSelect={selectKey} currency={currency} netName={netName} title={trendTitle} />
              <div className="hint">Blue columns are above zero, red columns below. Select a column to review it.</div>
            </>
          )}
        </div>
      </div>

      {!biz && data.total.byBusiness.length > 1 && (
        <div className="card flush" style={{ marginTop: 16 }}>
          <div className="card-pad review-sub-head">
            <h3>Each business</h3>
            <span className="section-note">Select a business to see its own review</span>
          </div>
          <div className="table-wrap">
            <table className="compare-table">
              <thead>
                <tr>
                  <th>Business</th>
                  <th className="num">Sales</th>
                  <th className="num">{short ? "Less purch." : "Net"} {curHead}</th>
                  <th className="num">{short ? "Less purch." : "Net"} {prevHead}</th>
                  <th className="num">Change</th>
                </tr>
              </thead>
              <tbody>
                {data.total.byBusiness.map((b) => (
                  <tr key={b.id} className="clickable" onClick={() => setScope(String(b.id))}>
                    <td className="strong">
                      <button type="button" className="link">
                        {b.name}
                      </button>
                    </td>
                    <td className="num">{fmt(b.sales)}</td>
                    <td className={`num${b.net < 0 ? " neg" : ""}`}>{fmt(b.net)}</td>
                    <td className={`num${b.previousNet < 0 ? " neg" : ""}`}>{fmt(b.previousNet)}</td>
                    <td className={`num${b.netChange < 0 ? " neg" : ""}`}>{signed(b.netChange)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
