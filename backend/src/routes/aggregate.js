const express = require("express");
const { pool } = require("../db");
const { requireAuth, requireSuperAdmin } = require("../middleware/auth");
const ins = require("../insights");

const router = express.Router();

// Cross-business totals for a date range — super admin only (this is the "aggregated reports" requirement).
// GET /api/reports/aggregate?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/aggregate", requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ error: "from and to dates are required." });

    const { rows } = await pool.query(
      `SELECT b.id AS business_id, b.name AS business_name,
              t.type,
              t.payment_method,
              SUM(t.amount)::numeric(14,2) AS total
       FROM transactions t
       JOIN businesses b ON b.id = t.business_id
       WHERE t.occurred_on BETWEEN $1 AND $2 AND t.deleted_at IS NULL
       GROUP BY b.id, b.name, t.type, t.payment_method
       ORDER BY b.name`,
      [from, to]
    );

    const byBusiness = {};
    for (const r of rows) {
      const key = r.business_id;
      if (!byBusiness[key]) {
        byBusiness[key] = {
          businessId: key,
          businessName: r.business_name,
          salesCash: 0,
          salesCard: 0,
          sales: 0,
          expense: 0,
          fixedCost: 0,
          salary: 0,
        };
      }
      const b = byBusiness[key];
      const amt = Number(r.total);
      if (r.type === "sales") {
        b.sales += amt;
        if (r.payment_method === "card") b.salesCard += amt;
        else b.salesCash += amt;
      } else if (r.type === "expense") b.expense += amt;
      else if (r.type === "fixed_cost") b.fixedCost += amt;
      else if (r.type === "salary") b.salary += amt;
    }
    const perBusiness = Object.values(byBusiness).map((b) => ({
      ...b,
      outflow: b.expense + b.fixedCost + b.salary,
      net: b.sales - (b.expense + b.fixedCost + b.salary),
    }));

    const grandTotal = perBusiness.reduce(
      (acc, b) => {
        acc.sales += b.sales;
        acc.expense += b.expense;
        acc.fixedCost += b.fixedCost;
        acc.salary += b.salary;
        return acc;
      },
      { sales: 0, expense: 0, fixedCost: 0, salary: 0 }
    );
    grandTotal.outflow = grandTotal.expense + grandTotal.fixedCost + grandTotal.salary;
    grandTotal.net = grandTotal.sales - grandTotal.outflow;

    res.json({ from, to, perBusiness, grandTotal });
  } catch (e) {
    next(e);
  }
});

// Owner review: a month, week or day compared with the one before, the reasons the result moved,
// points to check, and a trend.
//   GET /api/reports/insights?month=YYYY-MM                  month vs previous month (default: last completed month)
//   GET /api/reports/insights?period=week&end=YYYY-MM-DD     7 days ending `end` vs the 7 days before (default: ending yesterday)
//   GET /api/reports/insights?period=day&date=YYYY-MM-DD     one day vs the same weekday a week earlier (default: yesterday)
// Week and day reviews leave out rent and salaries (monthly items) and compare sales less purchases.
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DOW_LONG = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
function addDays(d, n) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function dayWin(from, to) {
  const days = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1;
  return { from, to, days, fullMonth: false };
}
function rangeLabel(from, to) {
  if (from === to) return ins.dayLabel(from);
  const [, fm] = from.split("-");
  const [, tm] = to.split("-");
  return fm === tm ? `${Number(from.slice(8, 10))}–${ins.dayLabel(to)}` : `${ins.dayLabel(from)} – ${ins.dayLabel(to)}`;
}
function weekdayLabel(d) {
  return `${DOW[new Date(`${d}T00:00:00Z`).getUTCDay()]} ${ins.dayLabel(d)}`;
}
/** Rent and salaries removed: what is left is sales less purchases (for week/day reviews). */
function operating(m) {
  const out = { ...m, fixedCost: 0, salary: 0, fixedByType: { rent: 0, maintenance: 0, utilities: 0, other: 0 } };
  out.outflow = m.expense;
  out.net = Math.round((m.sales - m.expense) * 100) / 100;
  out.margin = m.sales > 0 ? (out.net / m.sales) * 100 : null;
  return out;
}

router.get("/insights", requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const today = ins.todayIn("Asia/Riyadh");
    const thisMonth = today.slice(0, 7);
    const yesterday = addDays(today, -1);
    const period = ["week", "day"].includes(req.query.period) ? req.query.period : "month";
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

    let key;
    let curWin;
    let prevWin;
    let yoyWin = null;
    let histWins;
    let trendDefs;
    let labels;
    let heads;
    let compareLine;
    let partial = false;
    let upTo = null;
    let month = null;
    let histUnit = "months";
    const extra = {};

    if (period === "month") {
      month = req.query.month || ins.addMonths(thisMonth, -1);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: "month must be YYYY-MM." });
      if (month > thisMonth) return res.status(400).json({ error: "That month has not started yet." });
      key = month;
      partial = month === thisMonth;
      upTo = partial ? Number(today.slice(8, 10)) : null;
      const prevMonth = ins.addMonths(month, -1);
      const yoyMonth = ins.addMonths(month, -12);
      curWin = ins.monthWindow(month, upTo);
      prevWin = ins.monthWindow(prevMonth, upTo);
      yoyWin = ins.monthWindow(yoyMonth, upTo);
      histWins = [1, 2, 3].map((n) => ins.monthWindow(ins.addMonths(month, -n)));
      trendDefs = Array.from({ length: 12 }, (_, i) => {
        const m = ins.addMonths(month, i - 11);
        const isNow = m === thisMonth;
        return {
          key: m,
          tick: ins.shortMonth(m).slice(0, 3),
          label: `${ins.monthName(m)}${isNow ? " (so far)" : ""}`,
          partial: isNow,
          win: isNow ? ins.monthWindow(m, Number(today.slice(8, 10))) : ins.monthWindow(m),
        };
      });
      const sameYear = month.slice(0, 4) === prevMonth.slice(0, 4);
      labels = {
        cur: ins.shortMonth(month),
        prev: sameYear ? ins.shortMonth(prevMonth) : ins.monthName(prevMonth),
        yoy: ins.monthName(yoyMonth),
        window: partial ? (upTo === 1 ? `1 ${ins.shortMonth(month)}` : `1–${upTo} ${ins.shortMonth(month)}`) : ins.monthName(month),
      };
      heads = {
        cur: partial ? labels.window : ins.monthName(month),
        prev: partial ? `Same days ${ins.shortMonth(prevMonth).slice(0, 3)}` : ins.monthName(prevMonth),
        ly: ins.monthName(yoyMonth),
      };
      compareLine = partial
        ? `${labels.window} compared with the same ${upTo === 1 ? "day" : "days"} of ${ins.monthName(prevMonth)}`
        : `${ins.monthName(month)} compared with ${ins.monthName(prevMonth)}`;
      Object.assign(extra, { month, previousMonth: prevMonth, lastYearMonth: yoyMonth, upToDay: upTo });
    } else if (period === "week") {
      const end = req.query.end || yesterday;
      if (!isDate(end)) return res.status(400).json({ error: "end must be YYYY-MM-DD." });
      if (end > today) return res.status(400).json({ error: "That week has not ended yet." });
      key = end;
      partial = end === today;
      curWin = dayWin(addDays(end, -6), end);
      prevWin = dayWin(addDays(end, -13), addDays(end, -7));
      histWins = [1, 2, 3, 4].map((k) => dayWin(addDays(end, -6 - 7 * k), addDays(end, -7 * k)));
      histUnit = "weeks";
      trendDefs = Array.from({ length: 12 }, (_, i) => {
        const e = addDays(end, -7 * (11 - i));
        const w = dayWin(addDays(e, -6), e);
        return { key: e, tick: ins.dayLabel(e), label: rangeLabel(w.from, w.to), partial: e === today, win: w };
      });
      labels = { cur: rangeLabel(curWin.from, curWin.to), prev: `the week before (${rangeLabel(prevWin.from, prevWin.to)})`, window: rangeLabel(curWin.from, curWin.to) };
      heads = { cur: rangeLabel(curWin.from, curWin.to), prev: rangeLabel(prevWin.from, prevWin.to), ly: "" };
      compareLine = `${rangeLabel(curWin.from, curWin.to)} compared with ${rangeLabel(prevWin.from, prevWin.to)}`;
    } else {
      const date = req.query.date || yesterday;
      if (!isDate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD." });
      if (date > today) return res.status(400).json({ error: "That day has not come yet." });
      key = date;
      partial = date === today;
      curWin = dayWin(date, date);
      const prevDay = addDays(date, -7);
      prevWin = dayWin(prevDay, prevDay);
      histWins = [1, 2, 3, 4].map((k) => dayWin(addDays(date, -7 * k), addDays(date, -7 * k)));
      histUnit = DOW_LONG[new Date(`${date}T00:00:00Z`).getUTCDay()];
      trendDefs = Array.from({ length: 14 }, (_, i) => {
        const d = addDays(date, i - 13);
        return { key: d, tick: String(Number(d.slice(8, 10))), label: weekdayLabel(d), partial: d === today, win: dayWin(d, d) };
      });
      labels = { cur: weekdayLabel(date), prev: weekdayLabel(prevDay), window: weekdayLabel(date) };
      heads = { cur: weekdayLabel(date), prev: weekdayLabel(prevDay), ly: "" };
      compareLine = `${weekdayLabel(date)} compared with the same day last week (${weekdayLabel(prevDay)})`;
    }

    const earliest = [curWin, prevWin, yoyWin, ...histWins, ...trendDefs.map((t) => t.win)].filter(Boolean).map((w) => w.from).sort()[0];
    const latest = [curWin, ...trendDefs.map((t) => t.win)].map((w) => w.to).sort().slice(-1)[0];
    const [{ rows }, { rows: bizRows }, { rows: span }] = await Promise.all([
      pool.query(
        `SELECT business_id, type, amount, payment_method, expense_category, fixed_cost_type,
                supplier_name, description, occurred_on
           FROM transactions
          WHERE deleted_at IS NULL AND occurred_on BETWEEN $1 AND $2`,
        [earliest, latest]
      ),
      pool.query("SELECT id, name, slug, currency, is_active FROM businesses ORDER BY name"),
      pool.query("SELECT to_char(MIN(occurred_on), 'YYYY-MM') AS first FROM transactions WHERE deleted_at IS NULL"),
    ]);

    const shortPeriod = period !== "month";
    const netName = shortPeriod ? "Sales less purchases" : null;
    const measure = (scopeRows, win) => {
      const m = ins.metrics(scopeRows, win);
      return shortPeriod ? operating(m) : m;
    };

    function analyse(scopeRows, currency, scope, businessChanges, parts) {
      const cur = measure(scopeRows, curWin);
      const prev = measure(scopeRows, prevWin);
      const yoy = yoyWin ? measure(scopeRows, yoyWin) : null;
      const history = histWins.map((w) => measure(scopeRows, w)).filter(ins.hasData);
      const projectedSales = period === "month" && partial && cur.sales ? Math.round((cur.sales / upTo) * ins.daysInMonth(month)) : null;
      // Today is still being entered, so it never counts as a missing day.
      const missing = scope === "business" && period !== "day" ? ins.missingSalesDates(cur, prev).filter((d) => d < today) : [];
      const analysis = ins.explain({
        cur,
        prev,
        yoy: yoy && ins.hasData(yoy) ? yoy : null,
        history,
        labels,
        partial: period === "month" && partial,
        currency,
        scope,
        businessChanges,
        parts,
        projectedSales,
        daysElapsed: upTo,
        missingSalesDates: missing,
        netName,
        histUnit,
        period,
      });
      if (shortPeriod && partial) analysis.checks.unshift({ level: "info", text: "Today is still in progress, so today's entries may not be complete yet." });
      const strip = (m) => {
        if (!m) return null;
        const { salesDates, suppliers, largest, ...rest } = m;
        return rest;
      };
      return {
        current: strip(cur),
        previous: strip(prev),
        lastYear: yoy && ins.hasData(yoy) ? strip(yoy) : null,
        projectedSales,
        analysis,
        _cur: cur,
        _prev: prev,
        _missing: missing,
      };
    }

    const businesses = [];
    for (const b of bizRows) {
      const bRows = rows.filter((r) => String(r.business_id) === String(b.id));
      if (!b.is_active && bRows.length === 0) continue;
      businesses.push({ id: b.id, name: b.name, slug: b.slug, currency: b.currency || "SAR", ...analyse(bRows, b.currency || "SAR", "business") });
    }
    const currencies = [...new Set(businesses.map((b) => b.currency))];
    const businessChanges = businesses.map((b) => ({
      name: b.name,
      netChange: b.current.net - b.previous.net,
      salesChange: b.current.sales - b.previous.sales,
    }));
    const parts = businesses.map((b) => ({ name: b.name, cur: b._cur, prev: b._prev, missingSalesDates: b._missing }));
    const total = analyse(rows, currencies.length === 1 ? currencies[0] : "", "total", businessChanges, parts);
    for (const x of [...businesses, total]) {
      delete x._cur;
      delete x._prev;
      delete x._missing;
    }
    total.byBusiness = businesses.map((b) => ({
      id: b.id,
      name: b.name,
      net: b.current.net,
      previousNet: b.previous.net,
      netChange: Math.round((b.current.net - b.previous.net) * 100) / 100,
      sales: b.current.sales,
      previousSales: b.previous.sales,
    }));

    const trend = trendDefs.map((d) => {
      const t = measure(rows, d.win);
      return {
        key: d.key,
        month: period === "month" ? d.key : undefined,
        tick: d.tick,
        label: d.label,
        partial: d.partial,
        sales: t.sales,
        expense: t.expense,
        fixedCost: t.fixedCost,
        salary: t.salary,
        outflow: t.outflow,
        net: t.net,
        margin: t.margin === null ? null : Math.round(t.margin * 10) / 10,
        byBusiness: Object.fromEntries(
          businesses.map((b) => {
            const bt = measure(rows.filter((r) => String(r.business_id) === String(b.id)), d.win);
            return [b.id, { sales: bt.sales, outflow: bt.outflow, net: bt.net }];
          })
        ),
      };
    });

    // Months that can be reviewed: from the first entry (at most 24 months back) up to this month.
    const first = span[0] && span[0].first ? span[0].first : thisMonth;
    const months = [];
    for (let m = thisMonth; m >= first && months.length < 24; m = ins.addMonths(m, -1)) months.push(m);

    res.json({
      period,
      key,
      today,
      yesterday,
      partial,
      labels,
      heads,
      compareLine,
      netName: netName || "Net income",
      window: { current: curWin, previous: prevWin },
      currency: currencies.length === 1 ? currencies[0] : "",
      months,
      ...extra,
      total,
      businesses,
      trend,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
