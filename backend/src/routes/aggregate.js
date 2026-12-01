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

// Owner monthly review: a month compared with the month before (like-for-like while the month is
// still running), the reasons net income moved, points to check, and a 12-month trend.
// GET /api/reports/insights?month=YYYY-MM   (default: the last completed month)
router.get("/insights", requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const today = ins.todayIn("Asia/Riyadh");
    const thisMonth = today.slice(0, 7);
    let month = req.query.month || ins.addMonths(thisMonth, -1);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: "month must be YYYY-MM." });
    if (month > thisMonth) return res.status(400).json({ error: "That month has not started yet." });

    const partial = month === thisMonth;
    const upTo = partial ? Number(today.slice(8, 10)) : null;
    const prevMonth = ins.addMonths(month, -1);
    const yoyMonth = ins.addMonths(month, -12);
    const curWin = ins.monthWindow(month, upTo);
    const prevWin = ins.monthWindow(prevMonth, upTo);
    const yoyWin = ins.monthWindow(yoyMonth, upTo);
    const histMonths = [1, 2, 3].map((n) => ins.addMonths(month, -n));
    const trendMonths = Array.from({ length: 12 }, (_, i) => ins.addMonths(month, i - 11));

    const from = `${yoyMonth}-01`;
    const to = curWin.to;
    const [{ rows }, { rows: bizRows }, { rows: span }] = await Promise.all([
      pool.query(
        `SELECT business_id, type, amount, payment_method, expense_category, fixed_cost_type,
                supplier_name, description, occurred_on
           FROM transactions
          WHERE deleted_at IS NULL AND occurred_on BETWEEN $1 AND $2`,
        [from, to]
      ),
      pool.query("SELECT id, name, slug, currency, is_active FROM businesses ORDER BY name"),
      pool.query("SELECT to_char(MIN(occurred_on), 'YYYY-MM') AS first FROM transactions WHERE deleted_at IS NULL"),
    ]);

    const sameYear = month.slice(0, 4) === prevMonth.slice(0, 4);
    const labels = {
      cur: ins.shortMonth(month),
      prev: sameYear ? ins.shortMonth(prevMonth) : ins.monthName(prevMonth),
      yoy: ins.monthName(yoyMonth),
      window: partial ? (upTo === 1 ? `1 ${ins.shortMonth(month)}` : `1–${upTo} ${ins.shortMonth(month)}`) : ins.monthName(month),
    };

    function analyse(scopeRows, currency, scope, businessChanges, parts) {
      const cur = ins.metrics(scopeRows, curWin);
      const prev = ins.metrics(scopeRows, prevWin);
      const yoy = ins.metrics(scopeRows, yoyWin);
      const history = histMonths.map((m) => ins.metrics(scopeRows, ins.monthWindow(m))).filter(ins.hasData);
      const projectedSales = partial && cur.sales ? Math.round((cur.sales / upTo) * ins.daysInMonth(month)) : null;
      const analysis = ins.explain({
        cur,
        prev,
        yoy: ins.hasData(yoy) ? yoy : null,
        history,
        labels,
        partial,
        currency,
        scope,
        businessChanges,
        parts,
        projectedSales,
        daysElapsed: upTo,
        missingSalesDates: scope === "business" ? ins.missingSalesDates(cur, prev) : [],
      });
      const strip = (m) => {
        if (!m) return null;
        const { salesDates, suppliers, largest, ...rest } = m;
        return rest;
      };
      return {
        current: strip(cur),
        previous: strip(prev),
        lastYear: ins.hasData(yoy) ? strip(yoy) : null,
        projectedSales,
        analysis,
        _missing: scope === "business" ? ins.missingSalesDates(cur, prev) : [],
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
    const parts = businesses.map((b) => ({ name: b.name, cur: b.current, prev: b.previous, missingSalesDates: b._missing }));
    const total = analyse(rows, currencies.length === 1 ? currencies[0] : "", "total", businessChanges, parts);
    for (const b of businesses) delete b._missing;
    delete total._missing;
    total.byBusiness = businesses.map((b) => ({
      id: b.id,
      name: b.name,
      net: b.current.net,
      previousNet: b.previous.net,
      netChange: Math.round((b.current.net - b.previous.net) * 100) / 100,
      sales: b.current.sales,
      previousSales: b.previous.sales,
    }));

    const trend = trendMonths.map((m) => {
      const win = m === thisMonth ? ins.monthWindow(m, Number(today.slice(8, 10))) : ins.monthWindow(m);
      const t = ins.metrics(rows, win);
      return {
        month: m,
        partial: m === thisMonth,
        sales: t.sales,
        expense: t.expense,
        fixedCost: t.fixedCost,
        salary: t.salary,
        outflow: t.outflow,
        net: t.net,
        margin: t.margin === null ? null : Math.round(t.margin * 10) / 10,
        byBusiness: Object.fromEntries(
          businesses.map((b) => {
            const bt = ins.metrics(rows.filter((r) => String(r.business_id) === String(b.id)), win);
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
      today,
      month,
      previousMonth: prevMonth,
      lastYearMonth: yoyMonth,
      partial,
      upToDay: upTo,
      labels,
      window: { current: curWin, previous: prevWin },
      currency: currencies.length === 1 ? currencies[0] : "",
      months,
      total,
      businesses,
      trend,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
