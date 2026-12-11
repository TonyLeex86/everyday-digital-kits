/*
 * CLD-02 browser core: a faithful port of ledger-reconciler/scripts/reconcile.py and
 * catchup-quote-calculator/scripts/quote.py for the live demo. Money is integer cents;
 * quote math is exact BigInt fractions. tests/test_js_parity.py checks this file against the
 * Python scripts on the whole synthetic dataset.
 * Everything runs in the visitor's browser. Nothing is uploaded anywhere.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------------ parsing
  function parseCents(raw) {
    if (raw === null || raw === undefined) return null;
    var s = String(raw).trim().replace(/−/g, "-").replace(/ /g, "");
    if (s === "") return null;
    var neg = false;
    if (s[0] === "(" && s[s.length - 1] === ")") { s = s.slice(1, -1).trim(); neg = true; }
    if (s[s.length - 1] === "-") { s = s.slice(0, -1).trim(); neg = !neg; }
    if (s[0] === "-") { s = s.slice(1).trim(); neg = !neg; } else if (s[0] === "+") { s = s.slice(1).trim(); }
    s = s.replace(/\$/g, "").replace(/,/g, "").trim();
    if (!/^(\d+(\.\d{1,2})?|\.\d{1,2})$/.test(s)) throw new Error("not an exact money amount: " + raw);
    var parts = s.split(".");
    var cents = parseInt(parts[0] || "0", 10) * 100 + parseInt(((parts[1] || "") + "00").slice(0, 2), 10);
    return neg ? -cents : cents;
  }

  function money(c) {
    var neg = c < 0, a = Math.abs(c);
    var s = Math.floor(a / 100) + "." + ("0" + (a % 100)).slice(-2);
    return (neg ? "-" : "") + s;
  }

  function usd(c) {
    var s = money(Math.abs(c)).split(".");
    return (c < 0 ? "-" : "") + "$" + s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + s[1];
  }

  // days since epoch (UTC), from YYYY-MM-DD or MM/DD/YYYY or MM/DD/YY
  function parseDay(raw) {
    var s = String(raw || "").trim(), m, y, mo, d;
    if ((m = /^(\d{4})[-\/](\d{2})[-\/](\d{2})$/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4}|\d{2})$/.exec(s))) {
      mo = +m[1]; d = +m[2]; y = +m[3]; if (m[3].length === 2) y += y < 69 ? 2000 : 1900;
    } else throw new Error("unrecognized date: " + raw);
    var t = Date.UTC(y, mo - 1, d), back = new Date(t);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) throw new Error("invalid date: " + raw);
    return Math.round(t / 86400000);
  }

  function iso(day) { return new Date(day * 86400000).toISOString().slice(0, 10); }

  function parsePeriod(p) {
    var m = /^(\d{4})-(\d{2})$/.exec(p || "");
    if (!m || +m[2] < 1 || +m[2] > 12) throw new Error("period must look like YYYY-MM");
    var y = +m[1], mo = +m[2];
    return [Math.round(Date.UTC(y, mo - 1, 1) / 86400000), Math.round(Date.UTC(y, mo, 0) / 86400000)];
  }

  // RFC 4180 CSV -> array of arrays
  function parseCSV(text) {
    text = String(text).replace(/^﻿/, "");
    var rows = [], row = [], field = "", i = 0, q = false, ch;
    for (; i < text.length; i++) {
      ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        row.push(field); rows.push(row); row = []; field = "";
      } else field += ch;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function csvObjects(text) {
    var rows = parseCSV(text).filter(function (r) { return r.some(function (c) { return c.trim() !== ""; }); });
    if (!rows.length) return [];
    var h = rows[0].map(function (x) { return x.trim(); });
    return rows.slice(1).map(function (r) { var o = {}; h.forEach(function (k, i) { o[k] = r[i] === undefined ? "" : r[i]; }); return o; });
  }

  // ------------------------------------------------------------------ difflib.SequenceMatcher.ratio() port
  function seqRatio(a, b) {
    if (!a.length && !b.length) return 1;
    var b2j = {};
    for (var j = 0; j < b.length; j++) (b2j[b[j]] = b2j[b[j]] || []).push(j);
    function longest(alo, ahi, blo, bhi) {
      var besti = alo, bestj = blo, bestsize = 0, j2len = {};
      for (var i = alo; i < ahi; i++) {
        var newj2len = {}, js = b2j[a[i]] || [];
        for (var t = 0; t < js.length; t++) {
          var jj = js[t];
          if (jj < blo) continue;
          if (jj >= bhi) break;
          var k = (j2len[jj - 1] || 0) + 1;
          newj2len[jj] = k;
          if (k > bestsize) { besti = i - k + 1; bestj = jj - k + 1; bestsize = k; }
        }
        j2len = newj2len;
      }
      return [besti, bestj, bestsize];
    }
    var queue = [[0, a.length, 0, b.length]], matches = 0;
    while (queue.length) {
      var q = queue.pop(), m = longest(q[0], q[1], q[2], q[3]);
      if (m[2]) {
        matches += m[2];
        if (q[0] < m[0] && q[2] < m[1]) queue.push([q[0], m[0], q[2], m[1]]);
        if (m[0] + m[2] < q[1] && m[1] + m[2] < q[3]) queue.push([m[0] + m[2], q[1], m[1] + m[2], q[3]]);
      }
    }
    return 2 * matches / (a.length + b.length);
  }

  function tok(s) {
    var seen = {}, out = [];
    (String(s).toLowerCase().match(/[a-z]{3,}/g) || []).forEach(function (t) { if (!seen[t]) { seen[t] = 1; out.push(t); } });
    // Python sorts by code point; plain JS sort on ASCII lowercase is identical
    return out.sort().join(" ");
  }

  function pyRound3(x) {
    // Python round() is round-half-even on the binary double; ratios here are k/n with small n,
    // so half-way cases are exact: emulate banker's rounding at 3 decimals.
    var s = x * 1000, f = Math.floor(s), diff = s - f;
    var r = diff > 0.5 + 1e-9 ? f + 1 : diff < 0.5 - 1e-9 ? f : (f % 2 === 0 ? f : f + 1);
    return r / 1000;
  }

  function similarity(a, b) { return pyRound3(seqRatio(tok(a), tok(b))); }

  function checkNumbers(text) {
    var out = {}, re = /\b(\d{3,6})\b/g, m;
    while ((m = re.exec(text || ""))) out[m[1]] = 1;
    return out;
  }

  // ------------------------------------------------------------------ loading
  function loadBank(objs, account) {
    var rows = [];
    objs.forEach(function (r, i) {
      if (r.account !== account) return;
      var c = parseCents(r.amount);
      if (c === null) throw new Error("bank line " + (i + 2) + ": empty amount");
      rows.push({ id: "B" + (i + 2), date: parseDay(r.date), description: r.description, amount: c, line: i + 2 });
    });
    if (!rows.length) throw new Error("no bank rows for account " + account);
    return rows;
  }

  function loadLedger(objs, ledgerAccount, flip) {
    var rows = [];
    objs.forEach(function (r, i) {
      if (String(r.Account || "").trim() !== ledgerAccount) return;
      var c = parseCents(r.Amount);
      if (c === null) throw new Error("ledger line " + (i + 2) + ": empty amount");
      var parts = ["Type", "Num", "Name", "Memo"].filter(function (k) { return k in r; })
        .map(function (k) { return String(r[k] || "").trim(); }).filter(Boolean);
      rows.push({ id: "L" + (i + 2), date: parseDay(r.Date), description: parts.join(" "), num: String(r.Num || "").trim(),
        type: String(r.Type || "").trim().toLowerCase(), amount: flip ? -c : c, line: i + 2 });
    });
    if (!rows.length) throw new Error("no ledger rows for account " + ledgerAccount);
    return rows;
  }

  // ------------------------------------------------------------------ matching (mirrors reconcile.match)
  function cmpTuple(x, y) {
    for (var i = 0; i < x.length; i++) {
      if (x[i] < y[i]) return -1;
      if (x[i] > y[i]) return 1;
    }
    return 0;
  }
  function bankKey(b) { return [b.date, b.amount, b.description, b.line]; }
  function sortedBank(bank) { return bank.slice().sort(function (x, y) { return cmpTuple(bankKey(x), bankKey(y)); }); }

  function nearMissKind(a, b) {
    if (a === b) return null;
    var da = money(Math.abs(a)).replace(".", ""), db = money(Math.abs(b)).replace(".", "");
    if (da.length === db.length && da.split("").sort().join("") === db.split("").sort().join("")) return "digit_transposition";
    if (Math.abs(a - b) < 100) return "rounding_or_cents_error";
    return null;
  }

  function match(bank, ledger, window, transitDays) {
    var byAmt = {};
    ledger.slice().sort(function (x, y) { return cmpTuple([x.date, x.line], [y.date, y.line]); })
      .forEach(function (l) { (byAmt[l.amount] = byAmt[l.amount] || []).push(l); });
    var usedL = {}, usedB = {}, pairs = [], sb = sortedBank(bank);
    sb.forEach(function (b) {
      var best = null;
      (byAmt[b.amount] || []).forEach(function (l) {
        if (usedL[l.id]) return;
        var dd = Math.abs(b.date - l.date);
        if (dd > window) return;
        var score = [dd, -similarity(b.description, l.description), l.line];
        if (!best || cmpTuple(score, best[0]) < 0) best = [score, l];
      });
      if (best) { pairs.push([b, best[1], "exact"]); usedL[best[1].id] = 1; usedB[b.id] = 1; }
    });
    sb.forEach(function (b) {
      if (usedB[b.id]) return;
      var best = null, nums = checkNumbers(b.description);
      (byAmt[b.amount] || []).forEach(function (l) {
        if (usedL[l.id]) return;
        var lag = b.date - l.date;
        if (lag < 0 || lag > transitDays) return;
        var agree = !!l.num && !!nums[l.num], sim = similarity(b.description, l.description);
        if (!(agree || ((l.type === "check" || l.type === "deposit") && sim >= 0.5))) return;
        var score = [agree ? 0 : 1, lag, -sim, l.line];
        if (!best || cmpTuple(score, best[0]) < 0) best = [score, l];
      });
      if (best) { pairs.push([b, best[1], "in_transit"]); usedL[best[1].id] = 1; usedB[b.id] = 1; }
    });
    var near = [], taken = {};
    var leftL = ledger.slice().sort(function (x, y) { return cmpTuple([x.date, x.line], [y.date, y.line]); })
      .filter(function (l) { return !usedL[l.id]; });
    sb.forEach(function (b) {
      if (usedB[b.id]) return;
      for (var i = 0; i < leftL.length; i++) {
        var l = leftL[i];
        if (taken[l.id] || Math.abs(b.date - l.date) > window) continue;
        if ((b.amount > 0) !== (l.amount > 0)) continue;
        var kind = nearMissKind(b.amount, l.amount);
        if (kind) { near.push({ kind: kind, bank: b, ledger: l, difference: b.amount - l.amount }); taken[l.id] = 1; break; }
      }
    });
    return [pairs, near];
  }

  function row(r, extra) {
    var o = { id: r.id, date: iso(r.date), description: r.description, amount: money(r.amount) };
    if (extra) for (var k in extra) o[k] = extra[k];
    return o;
  }

  function sum(list, f) { return list.reduce(function (s, x) { return s + f(x); }, 0); }

  function reconcile(bank, ledger, period, opts) {
    opts = opts || {};
    var window = opts.window === undefined ? 3 : opts.window, transit = opts.transitDays === undefined ? 30 : opts.transitDays;
    var se = parsePeriod(period), start = se[0], end = se[1];
    var mm = match(bank, ledger, window, transit), pairs = mm[0], near = mm[1];
    var inp = function (d) { return d >= start && d <= end; };
    var b2l = {}, l2b = {};
    pairs.forEach(function (p) { b2l[p[0].id] = [p[1], p[2]]; l2b[p[1].id] = [p[0], p[2]]; });
    var bankP = bank.filter(function (b) { return inp(b.date); }), ledP = ledger.filter(function (l) { return inp(l.date); });
    var bankTotal = sum(bankP, function (b) { return b.amount; }), ledTotal = sum(ledP, function (l) { return l.amount; });
    var matched = [], bankOnly = [], prior = [], bookedAfter = [];
    bankP.forEach(function (b) {
      var p = b2l[b.id];
      if (!p) return bankOnly.push(b);
      if (p[0].date < start) prior.push([b, p[0]]);
      else if (p[0].date > end) bookedAfter.push([b, p[0]]);
      else matched.push([b, p[0], p[1]]);
    });
    var ledOnly = [], outstanding = [], clearedBefore = [];
    ledP.forEach(function (l) {
      var p = l2b[l.id];
      if (!p) return ledOnly.push(l);
      if (p[0].date > end) outstanding.push([l, p[0]]);
      else if (p[0].date < start) clearedBefore.push([l, p[0]]);
    });
    var outT = sum(outstanding, function (x) { return x[0].amount; }), cbT = sum(clearedBefore, function (x) { return x[0].amount; });
    var priorT = sum(prior, function (x) { return x[0].amount; }), baT = sum(bookedAfter, function (x) { return x[0].amount; });
    var unexplained = bankTotal - (ledTotal - outT - cbT + priorT + baT);
    var reasons = [], statement = null;
    if (opts.opening !== undefined && opts.opening !== null && opts.closing !== undefined && opts.closing !== null) {
      var computed = opts.opening + bankTotal;
      statement = { opening: money(opts.opening), bank_activity: money(bankTotal), computed_closing: money(computed),
        statement_closing: money(opts.closing), difference: money(computed - opts.closing), ok: computed === opts.closing };
      if (!statement.ok) reasons.push("bank export does not tie to the statement (off by " + money(computed - opts.closing) + ")");
    }
    if (bankOnly.length) reasons.push(bankOnly.length + " bank transaction(s) missing from the books");
    if (ledOnly.length) reasons.push(ledOnly.length + " book entr(y/ies) with no bank transaction");
    if (unexplained !== 0) reasons.push("unexplained difference " + money(unexplained));
    var status = reasons.length ? "NOT_RECONCILED" : (outstanding.length || bookedAfter.length) ? "RECONCILED_WITH_OUTSTANDING" : "RECONCILED";
    return {
      period: period, status: status, reconciled: status !== "NOT_RECONCILED", reasons: reasons, statement_check: statement,
      totals: { bank_activity: money(bankTotal), book_activity: money(ledTotal), outstanding_at_period_end: money(outT),
        prior_period_items_cleared: money(priorT), book_items_cleared_last_period: money(cbT),
        bank_items_booked_next_period: money(baT), unexplained_difference: money(unexplained) },
      counts: { bank_rows: bankP.length, book_rows: ledP.length, matched: matched.length, bank_only: bankOnly.length, book_only: ledOnly.length },
      bank_only: bankOnly.map(function (b) { return row(b); }),
      book_only: ledOnly.map(function (l) { return row(l); }),
      outstanding: outstanding.map(function (x) { return row(x[0], { clears_on: iso(x[1].date) }); }),
      booked_after_period: bookedAfter.map(function (x) { return row(x[0], { booked_on: iso(x[1].date) }); }),
      near_misses: near.filter(function (n) { return inp(n.bank.date) || inp(n.ledger.date); }).map(function (n) {
        return { kind: n.kind, bank: row(n.bank), ledger: row(n.ledger), difference: money(n.difference) };
      })
    };
  }

  // ------------------------------------------------------------------ quote (mirrors quote.py, exact fractions)
  function F(n, d) { // BigInt fraction
    n = BigInt(n); d = BigInt(d === undefined ? 1 : d);
    if (d < 0n) { n = -n; d = -d; }
    return { n: n, d: d };
  }
  function dec(s) { // "0.16" -> fraction
    var m = /^(\d+)(?:\.(\d+))?$/.exec(String(s).trim());
    if (!m) throw new Error("not a number: " + s);
    var frac = m[2] || "";
    return F(BigInt(m[1] + frac), 10n ** BigInt(frac.length));
  }
  function add(a, b) { return F(a.n * b.d + b.n * a.d, a.d * b.d); }
  function mul(a, b) { return F(a.n * b.n, a.d * b.d); }
  function div(a, b) { return F(a.n * b.d, a.d * b.n); }
  function ceilTo(a, step) { // smallest multiple of step >= a
    var q = div(a, step), k = q.n / q.d;
    if (k * q.d < q.n) k += 1n;
    return mul(F(k), step);
  }
  function cmpF(a, b) { var x = a.n * b.d, y = b.n * a.d; return x < y ? -1 : x > y ? 1 : 0; }
  function toCents(a) { var c = ceilTo(a, dec("0.01")); return Number(c.n * 100n / c.d); }
  function hoursOf(minutes) { return ceilTo(div(minutes, F(60)), dec("0.1")); }
  function fmt1(a) { var t = a.n * 10n / a.d; return (t / 10n) + "." + (t % 10n); }

  var MODEL = { setup_hours: "2.0", recon: "20", per_txn: "0.5", per_uncat: "2.5", missing_h: "0.75", payroll_h: "0.5",
    sales_tax_h: "0.5", inventory_h: "1.0", buffer: "0.15", rush: "1.25", round_catchup: "25", round_monthly: "5",
    monthly_eff: "0.8", monthly_min: "150", bundle_discount: "0.10", installments: 3 };

  function quote(p) {
    var months = p.months_behind | 0, accts = p.accounts || [];
    if (months < 1 || months > 60) throw new Error("months_behind must be 1..60");
    if (!accts.length) throw new Error("at least one account");
    var txns = accts.reduce(function (s, a) { return s + (a.avg_monthly_transactions | 0); }, 0);
    var share = dec(p.uncategorized_share || "0"), rate = dec(p.hourly_rate || "85.00");
    if (cmpF(share, F(1)) > 0) throw new Error("uncategorized_share must be 0..1");
    var lines = [["Reconciliation", mul(dec(MODEL.recon), F(accts.length))], ["Transaction review", mul(dec(MODEL.per_txn), F(txns))],
      ["Uncategorized research", mul(mul(dec(MODEL.per_uncat), F(txns)), share)]];
    if (p.payroll) lines.push(["Payroll tie-out", mul(dec(MODEL.payroll_h), F(60))]);
    if (p.sales_tax) lines.push(["Sales tax tie-out", mul(dec(MODEL.sales_tax_h), F(60))]);
    if (p.inventory) lines.push(["Inventory adjustments", mul(dec(MODEL.inventory_h), F(60))]);
    var perMonth = lines.reduce(function (s, l) { return add(s, l[1]); }, F(0));
    var breakdown = [["Setup & intake", mul(dec(MODEL.setup_hours), F(60))]].concat(lines.map(function (l) { return [l[0] + " x " + months + " mo", mul(l[1], F(months))]; }));
    var missing = p.missing_statement_months | 0;
    if (missing) breakdown.push(["Chasing " + missing + " missing statement month(s)", mul(mul(dec(MODEL.missing_h), F(60)), F(missing))]);
    var base = breakdown.reduce(function (s, l) { return add(s, l[1]); }, F(0));
    var buffer = mul(base, dec(MODEL.buffer)), total = add(base, buffer);
    if (p.rush) total = mul(total, dec(MODEL.rush));
    var hours = hoursOf(total);
    var catchup = ceilTo(mul(hours, rate), dec(MODEL.round_catchup));
    var mHours = hoursOf(mul(mul(perMonth, add(F(1), dec(MODEL.buffer))), dec(MODEL.monthly_eff)));
    var monthly = ceilTo(mul(mHours, rate), dec(MODEL.round_monthly));
    if (cmpF(monthly, dec(MODEL.monthly_min)) < 0) monthly = dec(MODEL.monthly_min);
    var bundle = ceilTo(mul(catchup, add(F(1), mul(F(-1), dec(MODEL.bundle_discount)))), dec(MODEL.round_catchup));
    var inst = ceilTo(div(catchup, F(MODEL.installments)), dec("0.01"));
    return {
      estimated_hours: fmt1(hours), monthly_hours: fmt1(mHours),
      catchup: money(toCents(catchup)), bundle: money(toCents(bundle)), monthly: money(toCents(monthly)), installment: money(toCents(inst)),
      transactions_per_month: txns,
      breakdown: breakdown.map(function (l) { return { item: l[0], hours: fmt1(hoursOf(l[1])) }; })
        .concat([{ item: "Review buffer 15%", hours: fmt1(hoursOf(buffer)) }])
    };
  }

  var api = { parseCents: parseCents, money: money, usd: usd, parseDay: parseDay, iso: iso, parseCSV: parseCSV, csvObjects: csvObjects,
    similarity: similarity, loadBank: loadBank, loadLedger: loadLedger, reconcile: reconcile, quote: quote };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CLD02 = api;
})(typeof window !== "undefined" ? window : this);
