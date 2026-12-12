/**
 * Monthly review for the owner: compares a month with the month before (and the same month last
 * year when there is data), works out WHY net income moved, and writes the reasons in plain English.
 *
 * Pure functions only (no database access), so the analysis can be tested on its own.
 *
 * Method (standard month-on-month variance analysis):
 *  - Net income = sales - (purchases/expenses + fixed costs + salaries). The change in net income
 *    is split into the change in each of those four lines; the biggest movements are the reasons.
 *  - Sales change = (change in trading days x old average per day) + (change in average per day x
 *    new trading days), so it is clear whether sales moved because of more/fewer trading days or
 *    because each day sold more/less.
 *  - Purchases are explained by category and supplier, and as a share of sales (cost ratio).
 *  - Fixed costs and salaries that appear in only one of the two months are flagged as timing
 *    differences (e.g. rent paid quarterly, salaries not yet entered), not as real cost changes.
 *  - A month still in progress is compared like-for-like: day 1..N against day 1..N of last month.
 */

const EXPENSE_CATEGORIES = ["supplies", "utilities", "maintenance", "transport", "marketing", "other"];
const CATEGORY_LABEL = {
  supplies: "supplies",
  utilities: "utilities",
  maintenance: "maintenance",
  transport: "transport",
  marketing: "marketing",
  other: "other purchases",
};
const FIXED_LABEL = { rent: "rent", maintenance: "maintenance", utilities: "utilities", other: "other fixed costs" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------- dates ----------

function todayIn(timeZone = "Asia/Riyadh", now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
function daysInMonth(ym) {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
function addMonths(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function monthName(ym) {
  const [y, m] = ym.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
function shortMonth(ym) {
  return MONTHS[Number(ym.slice(5, 7)) - 1];
}
function dayLabel(dateStr) {
  const [, m, d] = dateStr.split("-").map(Number);
  return `${d} ${MON[m - 1]}`;
}
function dateStr(v) {
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
}
/** Window for month `ym`, optionally limited to the first `upToDay` days. */
function monthWindow(ym, upToDay) {
  const last = daysInMonth(ym);
  const end = Math.min(upToDay || last, last);
  return { from: `${ym}-01`, to: `${ym}-${String(end).padStart(2, "0")}`, days: end, fullMonth: end === last };
}
function datesBetween(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// ---------- numbers ----------

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
function money(n, currency = "SAR") {
  const v = Math.abs(Number(n) || 0);
  // Notices read better in whole riyals; the tables show the exact figures.
  const s = Math.round(v).toLocaleString("en-US");
  return `${currency} ${s}`;
}
function pctChange(cur, prev) {
  if (!prev) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}
function pctText(p) {
  if (p === null || !Number.isFinite(p)) return "";
  const r = Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : Math.round(Math.abs(p) * 10) / 10;
  return `${r}%`;
}
function share(part, whole) {
  return whole > 0 ? (part / whole) * 100 : null;
}

// ---------- metrics ----------

function emptyMetrics(win) {
  return {
    from: win.from,
    to: win.to,
    days: win.days,
    sales: 0,
    salesCash: 0,
    salesCard: 0,
    expense: 0,
    fixedCost: 0,
    salary: 0,
    outflow: 0,
    net: 0,
    margin: null,
    purchaseRatio: null,
    entries: 0,
    salesDays: 0,
    avgDailySales: 0,
    expenseByCategory: Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, 0])),
    fixedByType: { rent: 0, maintenance: 0, utilities: 0, other: 0 },
    suppliers: {},
    salesDates: [],
    largest: null, // largest single expense/fixed-cost entry
  };
}

/** Totals for the rows (already limited to one business or all) that fall inside `win`. */
function metrics(rows, win) {
  const m = emptyMetrics(win);
  const salesDates = new Set();
  for (const r of rows) {
    const d = dateStr(r.occurred_on);
    if (d < win.from || d > win.to) continue;
    const amt = Number(r.amount) || 0;
    m.entries += 1;
    if (r.type === "sales") {
      m.sales += amt;
      if (r.payment_method === "card") m.salesCard += amt;
      else m.salesCash += amt;
      if (amt > 0) salesDates.add(d);
    } else if (r.type === "expense") {
      m.expense += amt;
      const c = EXPENSE_CATEGORIES.includes(r.expense_category) ? r.expense_category : "other";
      m.expenseByCategory[c] += amt;
    } else if (r.type === "fixed_cost") {
      m.fixedCost += amt;
      const t = m.fixedByType[r.fixed_cost_type] !== undefined ? r.fixed_cost_type : "other";
      m.fixedByType[t] += amt;
    } else if (r.type === "salary") {
      m.salary += amt;
    }
    if ((r.type === "expense" || r.type === "fixed_cost") && r.supplier_name) {
      const key = String(r.supplier_name).trim();
      if (key) m.suppliers[key] = (m.suppliers[key] || 0) + amt;
    }
    if ((r.type === "expense" || r.type === "fixed_cost") && (!m.largest || amt > m.largest.amount)) {
      m.largest = {
        amount: amt,
        date: d,
        type: r.type,
        description: r.description || "",
        supplier: r.supplier_name || "",
        category: r.type === "expense" ? r.expense_category || "other" : r.fixed_cost_type || "other",
      };
    }
  }
  m.outflow = m.expense + m.fixedCost + m.salary;
  m.net = m.sales - m.outflow;
  m.margin = share(m.net, m.sales);
  m.purchaseRatio = share(m.expense, m.sales);
  m.salesDates = [...salesDates].sort();
  m.salesDays = salesDates.size;
  m.avgDailySales = m.salesDays ? m.sales / m.salesDays : 0;
  for (const k of ["sales", "salesCash", "salesCard", "expense", "fixedCost", "salary", "outflow", "net", "avgDailySales"]) m[k] = round2(m[k]);
  return m;
}

function hasData(m) {
  return !!m && m.entries > 0;
}

// ---------- the explanation ----------

/**
 * @param o.cur, o.prev           metrics for the month and the comparison window
 * @param o.yoy                    metrics for the same month last year (or null)
 * @param o.history                metrics for up to 3 full months before the month (for averages)
 * @param o.labels                 { cur: "November", prev: "October", window: "1–15 December" ... }
 * @param o.partial                true when the month is still in progress
 * @param o.currency               "SAR"
 * @param o.scope                  "business" | "total"
 * @param o.businessChanges        (total only) [{ name, netChange, salesChange }]
 * @param o.projectedSales         (partial only) sales at the current daily pace for the full month
 */
function explain(o) {
  const { cur, prev, yoy, history = [], labels, partial, currency = "SAR", scope, businessChanges = [] } = o;
  // Week/day reviews leave out rent and salaries (they are monthly) and compare sales less purchases.
  const NET = o.netName || "Net income";
  const histUnit = o.histUnit || "months";
  const M = (n) => money(n, currency);
  const reasons = [];
  const checks = [];
  const reclassified = [];

  if (!hasData(cur) && !hasData(prev)) {
    return {
      tone: "none",
      headline: `No entries for ${labels.cur} or ${labels.prev}.`,
      summary: "",
      reasons,
      checks,
      netChange: 0,
      netChangePct: null,
    };
  }
  if (!hasData(cur)) {
    return {
      tone: "none",
      headline: `Nothing has been entered for ${labels.cur} yet.`,
      summary: `${labels.prev.charAt(0).toUpperCase()}${labels.prev.slice(1)} had sales of ${M(prev.sales)}. Check that the entries are up to date.`,
      reasons,
      checks,
      netChange: null,
      netChangePct: null,
    };
  }
  if (!hasData(prev)) {
    return {
      tone: "none",
      headline: o.netName
        ? `${labels.cur}: sales of ${M(cur.sales)}, ${NET.toLowerCase()} ${cur.net < 0 ? "−" : ""}${M(cur.net)}.`
        : `${labels.cur}: net ${cur.net >= 0 ? "income" : "loss"} of ${M(cur.net)} on sales of ${M(cur.sales)}.`,
      summary: o.period && o.period !== "month"
        ? `No entries were made for ${labels.prev}, so there is nothing to compare with.`
        : `There are no entries for ${labels.prev}, so there is nothing to compare with yet.`,
      reasons,
      checks,
      netChange: null,
      netChangePct: null,
    };
  }

  const dNet = round2(cur.net - prev.net);
  const dSales = round2(cur.sales - prev.sales);
  const dExpense = round2(cur.expense - prev.expense);
  const dFixed = round2(cur.fixedCost - prev.fixedCost);
  const dSalary = round2(cur.salary - prev.salary);
  const scale = Math.max(cur.sales, prev.sales, cur.outflow, prev.outflow, 1);
  const noticeable = (v) => Math.abs(v) >= Math.max(scale * 0.01, 1);

  // ---- sales ----
  if (dSales !== 0) {
    const p = pctChange(cur.sales, prev.sales);
    let t = `Sales ${dSales > 0 ? "rose" : "fell"} by ${M(dSales)}${p !== null ? ` (${dSales > 0 ? "+" : "−"}${pctText(p)})` : ""} to ${M(cur.sales)}.`;
    if (cur.salesDays && prev.salesDays && !(cur.days === 1 && prev.days === 1)) {
      const daysEffect = (cur.salesDays - prev.salesDays) * prev.avgDailySales;
      const rateEffect = (cur.avgDailySales - prev.avgDailySales) * cur.salesDays;
      const ap = pctChange(cur.avgDailySales, prev.avgDailySales);
      const avgTxt =
        ap !== null && Math.abs(ap) < 1
          ? `average sales per trading day stayed about the same (${M(cur.avgDailySales)})`
          : `average sales per trading day ${cur.avgDailySales >= prev.avgDailySales ? "went up" : "went down"} from ${M(prev.avgDailySales)} to ${M(cur.avgDailySales)}${ap !== null ? ` (${ap >= 0 ? "+" : "−"}${pctText(ap)})` : ""}`;
      const daysTxt = `sales were recorded on ${cur.salesDays} day${cur.salesDays === 1 ? "" : "s"} against ${prev.salesDays}`;
      if (cur.salesDays !== prev.salesDays && Math.abs(daysEffect) > Math.abs(rateEffect)) {
        t += ` This is mainly because ${daysTxt}; the ${avgTxt}.`;
      } else if (Math.abs(rateEffect) >= 1) {
        t += ` This is mainly because the ${avgTxt}${cur.salesDays !== prev.salesDays ? `, while ${daysTxt}` : ""}.`;
      }
    } else if (!cur.salesDays) {
      t += ` No sales were recorded in ${labels.cur}${partial ? " so far" : ""}.`;
    }
    const s1 = share(cur.salesCard, cur.sales);
    const s0 = share(prev.salesCard, prev.sales);
    if (s1 !== null && s0 !== null && Math.abs(s1 - s0) >= 10) {
      t += ` Card payments are now ${Math.round(s1)}% of sales (${Math.round(s0)}% before).`;
    }
    if (scope === "total" && businessChanges.length > 1) {
      const top = [...businessChanges].sort((a, b) => Math.abs(b.salesChange) - Math.abs(a.salesChange))[0];
      if (top && top.salesChange) t += ` The biggest change was at ${top.name} (${top.salesChange > 0 ? "+" : "−"}${M(top.salesChange)}).`;
    }
    let short = `Sales ${dSales > 0 ? "+" : "−"}${M(dSales)}${p !== null ? ` (${dSales > 0 ? "+" : "−"}${pctText(p)})` : ""}`;
    if (cur.salesDays && prev.salesDays && !(cur.days === 1 && prev.days === 1)) {
      const daysEffect = (cur.salesDays - prev.salesDays) * prev.avgDailySales;
      const rateEffect = (cur.avgDailySales - prev.avgDailySales) * cur.salesDays;
      if (cur.salesDays !== prev.salesDays && Math.abs(daysEffect) > Math.abs(rateEffect)) short += cur.salesDays > prev.salesDays ? " — more trading days" : " — fewer days with sales";
      else if (Math.abs(rateEffect) >= 1) short += rateEffect > 0 ? " — more sold per day" : " — less sold per day";
    }
    if (scope === "total" && businessChanges.length > 1) {
      const top = [...businessChanges].sort((a, b) => Math.abs(b.salesChange) - Math.abs(a.salesChange))[0];
      if (top && top.salesChange && Math.sign(top.salesChange) === Math.sign(dSales)) short += `, mainly ${top.name}`;
    }
    reasons.push({ key: "sales", impact: dSales, text: t, short });
  }

  // ---- purchases / expenses ----
  if (dExpense !== 0) {
    const p = pctChange(cur.expense, prev.expense);
    let t = `Purchases and running expenses ${dExpense > 0 ? "rose" : "fell"} by ${M(dExpense)}${p !== null ? ` (${dExpense > 0 ? "+" : "−"}${pctText(p)})` : ""} to ${M(cur.expense)}.`;
    const cats = EXPENSE_CATEGORIES.map((c) => ({ c, d: round2(cur.expenseByCategory[c] - prev.expenseByCategory[c]) }))
      .filter((x) => x.d !== 0 && Math.sign(x.d) === Math.sign(dExpense) && Math.abs(x.d) >= Math.abs(dExpense) * 0.15)
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d))
      .slice(0, 2);
    // Categories that moved the other way (e.g. supplies down while utilities went up).
    const offsets = EXPENSE_CATEGORIES.map((c) => ({ c, d: round2(cur.expenseByCategory[c] - prev.expenseByCategory[c]) }))
      .filter((x) => x.d !== 0 && Math.sign(x.d) !== Math.sign(dExpense))
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
    const catTxt = (x) => `${CATEGORY_LABEL[x.c]} (${x.d > 0 ? "+" : "−"}${M(x.d)})`;
    if (cats.length) {
      const bigOffset = offsets[0] && Math.abs(offsets[0].d) >= Math.abs(cats[0].d) * 0.25 ? offsets[0] : null;
      t += ` Most of the change is in ${cats.map(catTxt).join(" and ")}${bigOffset ? `, partly offset by ${catTxt(bigOffset)}` : ""}.`;
      // A category that appears from nothing while another drops by a similar amount usually means
      // purchases were entered under a different category, not that spending really changed.
      const top = cats[0];
      const zero = (c) => prev.expenseByCategory[c] === 0 || cur.expenseByCategory[c] === 0;
      if (scope !== "total" && bigOffset && Math.abs(bigOffset.d) >= Math.abs(top.d) * 0.6 && (zero(top.c) || zero(bigOffset.c))) {
        const first = CATEGORY_LABEL[top.c];
        reclassified.push(
          `${first.charAt(0).toUpperCase()}${first.slice(1)} ${top.d > 0 ? "went up" : "went down"} by ${M(top.d)} while ${CATEGORY_LABEL[bigOffset.c]} ${bigOffset.d > 0 ? "went up" : "went down"} by ${M(bigOffset.d)}. Check whether some purchases are now entered under a different category; if so, the real change in spending is smaller than it looks.`
        );
      }
    }
    const names = new Set([...Object.keys(cur.suppliers), ...Object.keys(prev.suppliers)]);
    const sup = [...names]
      .map((n) => ({ n, d: round2((cur.suppliers[n] || 0) - (prev.suppliers[n] || 0)), isNew: !prev.suppliers[n] }))
      .filter((x) => x.d !== 0 && Math.sign(x.d) === Math.sign(dExpense))
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d))[0];
    if (sup && Math.abs(sup.d) >= Math.abs(dExpense) * 0.25) {
      t += sup.isNew && sup.d > 0 ? ` New supplier in ${labels.cur}: ${sup.n} (${M(sup.d)}).` : ` Largest supplier change: ${sup.n} (${sup.d > 0 ? "+" : "−"}${M(sup.d)}).`;
    }
    if (cur.largest && cur.largest.type === "expense" && dExpense > 0 && cur.largest.amount >= cur.expense * 0.2 && cur.expense > 0) {
      const what = [cur.largest.description, cur.largest.supplier].filter(Boolean).join(" — ");
      t += ` It includes one large purchase of ${M(cur.largest.amount)} on ${dayLabel(cur.largest.date)}${what ? ` (${what.slice(0, 80)})` : ""}, which may be a one-off.`;
    }
    let short = `Purchases ${dExpense > 0 ? "+" : "−"}${M(dExpense)}${p !== null ? ` (${dExpense > 0 ? "+" : "−"}${pctText(p)})` : ""}`;
    if (cats.length) {
      const off = offsets[0] && Math.abs(offsets[0].d) >= Math.abs(cats[0].d) * 0.25 ? offsets[0] : null;
      short += off
        ? ` — ${CATEGORY_LABEL[cats[0].c]} ${cats[0].d > 0 ? "up" : "down"}, ${CATEGORY_LABEL[off.c]} ${off.d > 0 ? "up" : "down"}`
        : ` — mostly ${CATEGORY_LABEL[cats[0].c]}`;
    }
    reasons.push({ key: "expense", impact: -dExpense, text: t, short });
  }

  // Fixed costs / salaries for "all businesses": describe each business that moved, so timing
  // differences (rent paid quarterly, salaries not yet entered) are visible.
  const parts = o.parts || [];
  function byBusiness(field, labelFn) {
    const lines = [];
    let timing = false;
    for (const b of parts) {
      const a = b.cur[field];
      const was = b.prev[field];
      if (Math.abs(a - was) < 1) continue;
      if (a > 0 && was === 0) {
        lines.push(`${b.name}: ${labelFn(field)} of ${M(a)} recorded in ${labels.cur} but none in ${labels.prev}`);
        timing = true;
      } else if (was > 0 && a === 0) {
        lines.push(`${b.name}: no ${labelFn(field)} recorded in ${labels.cur}${partial ? " yet" : ""} (${M(was)} in ${labels.prev})`);
        timing = true;
      } else lines.push(`${b.name}: ${a > was ? "+" : "−"}${M(a - was)}`);
    }
    return { lines, timing };
  }
  if (scope === "total" && parts.length > 1 && (dFixed !== 0 || dSalary !== 0)) {
    if (dFixed !== 0) {
      const { lines, timing } = byBusiness("fixedCost", () => "fixed costs (rent etc.)");
      let t = `Fixed costs ${dFixed > 0 ? "rose" : "fell"} by ${M(dFixed)} to ${M(cur.fixedCost)}. ${lines.join("; ")}.`;
      if (timing) t += " Costs that appear in only one of the two months are usually timing differences (for example rent paid for several months at once), not a real change in cost.";
      reasons.push({ key: "fixed", impact: -dFixed, text: t, timing, short: `Fixed costs ${dFixed > 0 ? "+" : "−"}${M(dFixed)}${timing ? " — timing difference (e.g. rent)" : ""}` });
    }
    if (dSalary !== 0) {
      const { lines, timing } = byBusiness("salary", () => "salaries");
      let t = `Salaries ${dSalary > 0 ? "rose" : "fell"} by ${M(dSalary)} to ${M(cur.salary)}. ${lines.join("; ")}.`;
      if (timing && parts.some((b) => b.cur.salary === 0 && b.prev.salary > 0)) t += " If those salaries have been paid, they still need to be entered.";
      reasons.push({
        key: "salary",
        impact: -dSalary,
        text: t,
        timing,
        short: `Salaries ${dSalary > 0 ? "+" : "−"}${M(dSalary)}${parts.some((b) => b.cur.salary === 0 && b.prev.salary > 0) ? " — some not entered yet" : ""}`,
      });
    }
  }

  // ---- fixed costs (with timing differences) ----
  if (dFixed !== 0 && !(scope === "total" && parts.length > 1)) {
    let t =
      prev.fixedCost > 0 && cur.fixedCost > 0
        ? `Fixed costs ${dFixed > 0 ? "rose" : "fell"} by ${M(dFixed)} to ${M(cur.fixedCost)}.`
        : "";
    const timing = [];
    const moved = [];
    for (const k of Object.keys(FIXED_LABEL)) {
      const a = cur.fixedByType[k];
      const b = prev.fixedByType[k];
      if (a === b) continue;
      if (a > 0 && b === 0) timing.push(`${FIXED_LABEL[k]} of ${M(a)} was recorded in ${labels.cur} but not in ${labels.prev}`);
      else if (b > 0 && a === 0) timing.push(`no ${FIXED_LABEL[k]} was recorded in ${labels.cur}${partial ? " yet" : ""} (${M(b)} in ${labels.prev})`);
      else moved.push(`${FIXED_LABEL[k]} ${a > b ? "+" : "−"}${M(a - b)}`);
    }
    if (moved.length) t += ` Change: ${moved.join(", ")}.`;
    if (timing.length) {
      const s = timing.join("; ");
      t += ` ${s.charAt(0).toUpperCase()}${s.slice(1)} — this is usually a timing difference (for example rent paid for several months at once), not a real change in cost.`;
    }
    reasons.push({
      key: "fixed",
      impact: -dFixed,
      text: t.trim(),
      timing: timing.length > 0,
      short: `Fixed costs ${dFixed > 0 ? "+" : "−"}${M(dFixed)}${timing.length ? " — timing difference (e.g. rent)" : ""}`,
    });
  }

  // ---- salaries ----
  if (dSalary !== 0 && !(scope === "total" && parts.length > 1)) {
    let t;
    if (cur.salary === 0) {
      t = `No salaries were recorded in ${labels.cur}${partial ? " yet" : ""} (${M(prev.salary)} in ${labels.prev}). If they have been paid, they still need to be entered.`;
    } else if (prev.salary === 0) {
      t = `Salaries of ${M(cur.salary)} were recorded in ${labels.cur}, but none in ${labels.prev} — check whether ${labels.prev}'s salaries were entered in this month.`;
    } else {
      const p = pctChange(cur.salary, prev.salary);
      t = `Salaries ${dSalary > 0 ? "rose" : "fell"} by ${M(dSalary)} (${dSalary > 0 ? "+" : "−"}${pctText(p)}) to ${M(cur.salary)}.`;
    }
    reasons.push({
      key: "salary",
      impact: -dSalary,
      text: t,
      timing: cur.salary === 0 || prev.salary === 0,
      short: `Salaries ${dSalary > 0 ? "+" : "−"}${M(dSalary)}${cur.salary === 0 ? " — not entered yet" : prev.salary === 0 ? ` — none in ${labels.prev}` : ""}`,
    });
  }

  reasons.sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact));
  const shown = reasons.filter((r, i) => i === 0 || noticeable(r.impact));

  // ---- headline ----
  const netP = pctChange(cur.net, prev.net);
  const flat = Math.abs(dNet) < Math.max(scale * 0.01, 1);
  let tone = flat ? "flat" : dNet > 0 ? "up" : "down";
  let headline;
  const sameDays = o.daysElapsed === 1 ? "the same day of" : "the same days of";
  const against = partial ? `${sameDays} ${labels.prev}` : labels.prev;
  if (flat) {
    headline = o.netName
      ? `${NET} was about the same as ${against}: ${cur.net < 0 ? "−" : ""}${M(cur.net)}.`
      : `Net ${cur.net >= 0 ? "income" : "loss"} was about the same as ${against}: ${M(cur.net)}.`;
  } else if (prev.net > 0 && cur.net > 0) {
    headline = `${NET} ${dNet > 0 ? "rose" : "fell"} by ${M(dNet)} (${dNet > 0 ? "+" : "−"}${pctText(netP)}) to ${M(cur.net)}, compared with ${against}.`;
  } else {
    const word = (n) => (o.netName ? `${n < 0 ? "−" : ""}${M(n)}` : n >= 0 ? `a profit of ${M(n)}` : `a loss of ${M(n)}`);
    headline = `${o.netName ? NET : "The result"} moved from ${word(prev.net)} in ${partial ? `${sameDays} ${labels.prev}` : labels.prev} to ${word(cur.net)} — ${dNet > 0 ? "an improvement" : "a drop"} of ${M(dNet)}.`;
  }
  const lead = shown[0];
  const leadWords = {
    sales: dSales > 0 ? "higher sales" : "lower sales",
    expense: dExpense > 0 ? "higher purchases and expenses" : "lower purchases and expenses",
    fixed: dFixed > 0 ? "higher fixed costs" : "lower fixed costs",
    salary: dSalary > 0 ? "higher salaries" : "lower salaries",
  };
  let summary = "";
  if (!flat && lead) {
    const helped = shown.filter((r) => Math.sign(r.impact) === Math.sign(dNet));
    const against2 = shown.filter((r) => Math.sign(r.impact) !== Math.sign(dNet) && noticeable(r.impact));
    summary = `Main reason: ${leadWords[helped[0] ? helped[0].key : lead.key]}`;
    if (helped[1]) summary += `, together with ${leadWords[helped[1].key]}`;
    summary += ".";
    if (against2[0]) summary += ` ${leadWords[against2[0].key].charAt(0).toUpperCase()}${leadWords[against2[0].key].slice(1)} partly ${dNet > 0 ? "held it back" : "softened the drop"}.`;
    if (helped[0] && helped[0].timing) {
      summary += " Part of this is a timing difference — see below.";
      if (dNet > 0) tone = "up";
    }
  }

  // ---- points to check ----
  if (partial) {
    checks.push({
      level: "info",
      text: `${labels.cur} is still in progress, so this compares ${labels.window} with ${sameDays} ${labels.prev}.${
        o.daysElapsed < 7
          ? " It is too early in the month for a reliable trend; check again after the first week."
          : o.projectedSales
          ? ` At the current pace, ${labels.cur} sales would reach about ${M(o.projectedSales)}.`
          : ""
      }`,
    });
  }
  if (cur.net < 0 && hasData(cur) && !o.netName) {
    checks.push({ level: "warn", text: `${labels.cur} ${partial ? "is showing" : "closed with"} a loss of ${M(cur.net)}: costs (${M(cur.outflow)}) are higher than sales (${M(cur.sales)}).` });
  }
  const daily = o.period === "day"; // purchases are made in batches, so ratios mean little for one day
  if (!daily && cur.purchaseRatio !== null && prev.purchaseRatio !== null && cur.purchaseRatio - prev.purchaseRatio >= 5) {
    checks.push({
      level: "warn",
      text: `Purchases are ${Math.round(cur.purchaseRatio)}% of sales, up from ${Math.round(prev.purchaseRatio)}%. Check supplier prices, waste and stock levels.`,
    });
  } else if (!daily && cur.purchaseRatio !== null && prev.purchaseRatio !== null && prev.purchaseRatio - cur.purchaseRatio >= 5) {
    checks.push({ level: "info", text: `Purchases fell to ${Math.round(cur.purchaseRatio)}% of sales (from ${Math.round(prev.purchaseRatio)}%), which helped the margin.` });
  }
  // Leave out costs that appear in only one of the two months (timing), so they don't trigger a false alarm.
  let tCur = 0;
  let tPrev = 0;
  const timingSources = scope === "total" && parts.length > 1 ? parts.map((b) => ({ c: b.cur, p: b.prev })) : [{ c: cur, p: prev }];
  for (const { c, p } of timingSources) {
    for (const k of Object.keys(FIXED_LABEL)) {
      if (c.fixedByType[k] > 0 && !p.fixedByType[k]) tCur += c.fixedByType[k];
      if (p.fixedByType[k] > 0 && !c.fixedByType[k]) tPrev += p.fixedByType[k];
    }
    if (c.salary > 0 && !p.salary) tCur += c.salary;
    if (p.salary > 0 && !c.salary) tPrev += p.salary;
  }
  const sp = pctChange(cur.sales, prev.sales);
  const op = pctChange(cur.outflow - tCur, prev.outflow - tPrev);
  if (!daily && sp !== null && op !== null && op - sp >= 10 && cur.outflow - tCur > prev.outflow - tPrev) {
    checks.push({ level: "warn", text: `${o.netName ? "Purchases" : "Total costs"} grew faster than sales (${op >= 0 ? "+" : "−"}${pctText(op)} ${o.netName ? "purchases" : "costs"} against ${sp >= 0 ? "+" : "−"}${pctText(sp)} sales).` });
  }
  if (o.missingSalesDates && o.missingSalesDates.length) {
    const list = o.missingSalesDates.slice(0, 6).map(dayLabel).join(", ");
    const more = o.missingSalesDates.length > 6 ? ` and ${o.missingSalesDates.length - 6} more` : "";
    checks.push({ level: "warn", text: `No sales were entered on ${o.missingSalesDates.length} day${o.missingSalesDates.length === 1 ? "" : "s"} (${list}${more}). If the business was open, entries may be missing.` });
  }
  for (const text of reclassified) checks.push({ level: "warn", text });
  if (scope === "total") {
    for (const b of parts) {
      for (const k of EXPENSE_CATEGORIES) {
        const a = b.cur.expenseByCategory[k];
        const was = b.prev.expenseByCategory[k];
        if (was === 0 && a > 0 && a >= Math.max(b.cur.expense * 0.2, 1)) {
          const fell = EXPENSE_CATEGORIES.filter((o) => o !== k && b.prev.expenseByCategory[o] - b.cur.expenseByCategory[o] >= a * 0.6);
          if (fell.length) {
            checks.push({
              level: "warn",
              text: `${b.name}: ${CATEGORY_LABEL[k]} purchases of ${M(a)} appear in ${labels.cur} for the first time while ${CATEGORY_LABEL[fell[0]]} dropped by ${M(b.prev.expenseByCategory[fell[0]] - b.cur.expenseByCategory[fell[0]])}. Check whether purchases are now entered under a different category.`,
            });
          }
        }
      }
    }
  }
  const missingSalary = scope === "total" ? parts.filter((b) => b.cur.salary === 0 && b.prev.salary > 0).map((b) => b.name) : cur.salary === 0 && prev.salary > 0 ? ["x"] : [];
  if (missingSalary.length && dNet > 0) {
    checks.push({
      level: "warn",
      text:
        scope === "total"
          ? `The result looks better than it is: salaries for ${missingSalary.join(" and ")} are not entered yet for ${labels.cur}.`
          : `The result looks better than it is because ${labels.cur}'s salaries are not entered yet.`,
    });
  }
  if (scope === "total") {
    for (const b of parts) {
      if (b.missingSalesDates && b.missingSalesDates.length) {
        checks.push({ level: "warn", text: `${b.name}: no sales were entered on ${b.missingSalesDates.length} day${b.missingSalesDates.length === 1 ? "" : "s"} (${b.missingSalesDates.slice(0, 6).map(dayLabel).join(", ")}${b.missingSalesDates.length > 6 ? " …" : ""}).` });
      }
      if (b.cur.net < 0 && hasData(b.cur) && !o.netName) checks.push({ level: "warn", text: `${b.name} ${partial ? "is showing" : "made"} a loss of ${M(b.cur.net)}.` });
    }
  }
  const tooEarly = partial && o.daysElapsed < 7;
  if (history.length >= 2 && !tooEarly) {
    const avgSales = history.reduce((s, h) => s + h.sales, 0) / history.length;
    const avgNet = history.reduce((s, h) => s + h.net, 0) / history.length;
    const cs = partial && o.projectedSales ? o.projectedSales : cur.sales;
    const ap = pctChange(cs, avgSales);
    if (ap !== null) {
      checks.push({
        level: "info",
        text: `${partial ? "At the current pace, sales" : "Sales"} ${partial ? "would be" : "were"} ${pctText(ap)} ${ap >= 0 ? "above" : "below"} the average of the previous ${history.length} ${histUnit} (${M(avgSales)}; average ${o.netName ? NET.toLowerCase() : `net ${avgNet < 0 ? "loss" : "income"}`} ${avgNet < 0 && o.netName ? "−" : ""}${M(avgNet)}).`,
      });
    }
  }
  if (yoy && hasData(yoy)) {
    const ys = pctChange(cur.sales, yoy.sales);
    checks.push({
      level: "info",
      text: `Compared with ${labels.yoy}: sales ${ys === null ? `of ${M(cur.sales)}` : `${ys >= 0 ? "+" : "−"}${pctText(ys)}`}, net ${cur.net - yoy.net >= 0 ? "+" : "−"}${M(cur.net - yoy.net)}.`,
    });
  }

  if (o.period === "day" && dExpense !== 0) {
    checks.push({ level: "info", text: "Purchases are often bought for several days at once, so daily purchase figures jump around; sales are the better guide for a single day." });
  }
  if (o.period && o.period !== "month") {
    checks.push({ level: "info", text: "Rent and salaries are monthly, so they are left out here; see the monthly review for the full result." });
  }

  return {
    tone,
    headline,
    summary,
    reasons: shown.map(({ key, impact, text, short }) => ({ key, impact: round2(impact), text, short: short || text })),
    checks,
    netChange: dNet,
    netChangePct: netP === null ? null : Math.round(netP * 10) / 10,
  };
}

/** Dates in the window with no sales, for a business that normally trades most days. */
function missingSalesDates(cur, prev) {
  const days = cur.days;
  if (!days || !cur.salesDays) return [];
  const usual = Math.max(cur.salesDays / days, prev && prev.days ? prev.salesDays / prev.days : 0);
  if (usual < 0.75) return []; // not a daily-trading pattern
  const have = new Set(cur.salesDates);
  const gaps = datesBetween(cur.from, cur.to).filter((d) => !have.has(d));
  return gaps.length && gaps.length <= Math.ceil(days * 0.35) ? gaps : [];
}

module.exports = {
  todayIn,
  daysInMonth,
  addMonths,
  monthName,
  shortMonth,
  dayLabel,
  monthWindow,
  metrics,
  explain,
  missingSalesDates,
  hasData,
  EXPENSE_CATEGORIES,
};
