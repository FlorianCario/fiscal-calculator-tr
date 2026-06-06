// ─────────────────────────────────────────────────────────────────────────────
// FISCAL CALCULATOR TR — renderer process (vanilla JS + Tailwind via CDN)
// ─────────────────────────────────────────────────────────────────────────────

// ── CONSTANTS ────────────────────────────────────────────────────────────────
const ACC   = '#B3F800';
const TODAY = new Date();
const YEAR  = TODAY.getFullYear();

const SKIP_TYPES = new Set([
  'TRANSFER_IN','TRANSFER_OUT','CUSTOMER_INPAYMENT','CUSTOMER_OUTPAYMENT',
  'INTEREST','SAVINGS_INTEREST','CARD_TRANSACTION','ROUND_UP',
  'SAVINGS_PAYOUT','INTEREST_PAYOUT','REFERRAL_REWARD',
]);

// French tax deadlines (approximate — declare as "mid-May" each year)
function taxDeadlines(year) {
  return {
    declarationRevenu:  new Date(`${year + 1}-05-22`), // déclaration revenus N en mai N+1
    paiementSoldeIR:    new Date(`${year + 1}-09-15`), // solde IR (acompte sept)
    acompteJanvier:     new Date(`${year + 1}-02-15`), // acompte prélèvement
    formulaire2074:     new Date(`${year + 1}-05-22`), // annexe 2074 (PV)
    formulaire2086:     new Date(`${year + 1}-05-22`), // annexe 2086 (crypto)
  };
}

// ── FORMATTERS ───────────────────────────────────────────────────────────────
const fmt   = n => new Intl.NumberFormat('fr-FR', { style:'currency', currency:'EUR', minimumFractionDigits:2 }).format(n ?? 0);
const fmtN  = (n, d=4) => (+(n ?? 0)).toFixed(d);
const fmtDate = d => d.toLocaleDateString('fr-FR', { day:'2-digit', month:'long', year:'numeric' });
const daysUntil = d => Math.ceil((d - TODAY) / 86400000);
const clr   = n => n > 0 ? 'text-green-400' : n < 0 ? 'text-red-400' : 'text-gray-500';

// ── STATE ────────────────────────────────────────────────────────────────────
let state = {
  transactions: [],
  tmi: 30,
  peaOpenDate: '',
  activeTab: 'import',
};

function loadState() {
  try {
    const s = localStorage.getItem('tr_fiscal_v3');
    if (s) {
      const d = JSON.parse(s);
      if (d.transactions?.length) { state.transactions = d.transactions; state.activeTab = 'tableau_bord'; }
      if (d.tmi !== undefined)  state.tmi = d.tmi;
      if (d.peaOpenDate)        state.peaOpenDate = d.peaOpenDate;
    }
  } catch(e) {}
}

function saveState() {
  try {
    localStorage.setItem('tr_fiscal_v3', JSON.stringify({
      transactions: state.transactions, tmi: state.tmi, peaOpenDate: state.peaOpenDate,
    }));
  } catch(e) {}
}

// ── CSV PARSER ───────────────────────────────────────────────────────────────
function parseCSV(text) {
  const r = Papa.parse(text, { header:true, skipEmptyLines:true, dynamicTyping:false });
  return r.data.map(row => {
    const raw  = (row.datetime || row.date || '');
    const date = raw.includes('T') ? raw.split('T')[0] : raw.substring(0, 10);
    const year = date ? parseInt(date) : null;
    return {
      datetime: raw, date, year,
      accountType: (row.account_type || '').trim(),
      type:        (row.type         || '').trim(),
      assetClass:  (row.asset_class  || '').trim(),
      name:        (row.name         || '').trim(),
      symbol:      (row.symbol       || '').trim(),
      shares:      parseFloat(row.shares) || 0,
      price:       parseFloat(row.price)  || 0,
      amount:      parseFloat(row.amount) || 0,
      fee:         parseFloat(row.fee)    || 0,
      tax:         parseFloat(row.tax)    || 0,
      currency:    (row.currency || 'EUR').trim(),
      description: (row.description || '').trim(),
      transactionId: (row.transaction_id || '').trim(),
    };
  }).filter(t => t.date && t.year >= 2000 && t.year <= 2040);
}

// ── FIFO ENGINE ──────────────────────────────────────────────────────────────
function fifoCalc(txs) {
  const lots = {}, sales = [], dividends = [];
  const sorted = [...txs].sort((a, b) => (a.datetime || a.date).localeCompare(b.datetime || b.date));

  for (const tx of sorted) {
    if (SKIP_TYPES.has(tx.type)) continue;

    if (tx.type === 'BUY') {
      if (!lots[tx.symbol]) lots[tx.symbol] = [];
      const cost = Math.abs(tx.amount) + Math.abs(tx.fee);
      const pps  = tx.shares > 0 ? cost / tx.shares : 0;
      lots[tx.symbol].push({ shares: tx.shares, pps, date: tx.date, name: tx.name });

    } else if (tx.type === 'SELL') {
      if (!lots[tx.symbol]) lots[tx.symbol] = [];
      let rem = Math.abs(tx.shares);
      let costBasis = 0;
      const q = lots[tx.symbol];
      while (rem > 0.00001 && q.length > 0) {
        const lot  = q[0];
        const take = Math.min(rem, lot.shares);
        costBasis += take * lot.pps;
        lot.shares -= take; rem -= take;
        if (lot.shares < 0.00001) q.shift();
      }
      const soldShares  = Math.abs(tx.shares);
      const netProceeds = tx.amount + tx.fee;
      sales.push({
        date: tx.date, year: tx.year,
        symbol: tx.symbol, name: tx.name,
        shares: soldShares,
        pru: soldShares > 0 ? costBasis / soldShares : 0,
        netProceeds, costBasis,
        pnl: netProceeds - costBasis,
        fee: tx.fee, assetClass: tx.assetClass,
        incomplete: rem > 0.001,
        transactionId: tx.transactionId,
      });

    } else if (tx.type === 'DIVIDEND') {
      dividends.push({
        date: tx.date, year: tx.year,
        symbol: tx.symbol, name: tx.name,
        amount: tx.amount, tax: tx.tax,
        assetClass: tx.assetClass,
      });
    }
  }
  return { sales, dividends, lots };
}

// ── CTO CALC ─────────────────────────────────────────────────────────────────
function calcCTO(txs, tmi) {
  const stockTxs  = txs.filter(t => t.accountType === 'DEFAULT' && t.assetClass !== 'CRYPTO');
  const cryptoTxs = txs.filter(t => t.accountType === 'DEFAULT' && t.assetClass === 'CRYPTO');
  const stock  = fifoCalc(stockTxs);
  const crypto = fifoCalc(cryptoTxs);
  const r = tmi / 100;

  const allYears = new Set([
    ...stock.sales.map(s => s.year),
    ...stock.dividends.map(d => d.year),
    ...crypto.sales.map(s => s.year),
  ].filter(Boolean));

  let carryMV = 0;
  const byYear = {};

  for (const yr of [...allYears].sort()) {
    const ss = stock.sales.filter(s => s.year === yr);
    const ds = stock.dividends.filter(d => d.year === yr);
    const cs = crypto.sales.filter(s => s.year === yr);

    const pv  = ss.filter(s => s.pnl > 0).reduce((a, s) => a + s.pnl, 0);
    const mv  = ss.filter(s => s.pnl < 0).reduce((a, s) => a + s.pnl, 0);
    const netPV = pv + mv;
    const netPVAfterCarry = Math.max(0, netPV + carryMV);
    const newCarry = netPV < 0 ? Math.min(0, carryMV + netPV) : Math.max(0, carryMV - pv);

    const divs       = ds.reduce((a, d) => a + d.amount, 0);
    const withholding = ds.reduce((a, d) => a + Math.abs(d.tax), 0);

    const cpv  = cs.filter(s => s.pnl > 0).reduce((a, s) => a + s.pnl, 0);
    const cmv  = cs.filter(s => s.pnl < 0).reduce((a, s) => a + s.pnl, 0);
    const cnet = cpv + cmv;

    // PFU 30%
    const taxPFUStock  = Math.max(0, netPVAfterCarry) * 0.30 + divs * 0.30;
    const cAbove       = Math.max(0, cnet - 305);
    const taxPFUCrypto = cAbove * 0.30;
    const taxPFU       = taxPFUStock + taxPFUCrypto;

    // Barème progressif
    const irPV    = Math.max(0, netPVAfterCarry) * r;
    const psPV    = Math.max(0, netPVAfterCarry) * 0.172;
    const irDiv   = divs * 0.60 * r;
    const psDiv   = divs * 0.172;
    const taxBareme = irPV + psPV + irDiv + psDiv + taxPFUCrypto;

    carryMV = newCarry;
    byYear[yr] = {
      year: yr, sales: ss, dividends: ds, cryptoSales: cs,
      pv, mv, netPV, netPVAfterCarry, divs, withholding,
      cpv, cmv, cnet,
      taxPFU, taxBareme, taxPFUStock, taxPFUCrypto,
      carryMV: newCarry,
    };
  }
  return { byYear, stockLots: stock.lots, cryptoLots: crypto.lots };
}

// ── PEA CALC ─────────────────────────────────────────────────────────────────
function calcPEA(txs, peaOpenDate) {
  const all    = txs.filter(t => t.accountType === 'PEA');
  const sorted = [...all].sort((a, b) => a.date.localeCompare(b.date));
  const detectedOpen = sorted[0]?.date || null;
  const openDate     = peaOpenDate || detectedOpen;

  const deposits    = all.filter(t => t.type === 'CUSTOMER_INPAYMENT').reduce((a, t) => a + t.amount, 0);
  const withdrawals = all.filter(t => t.type === 'CUSTOMER_OUTPAYMENT').reduce((a, t) => a + Math.abs(t.amount), 0);
  const { sales, dividends, lots } = fifoCalc(all);

  const ageYears = openDate ? (Date.now() - new Date(openDate).getTime()) / (365.25 * 86400000) : null;
  const mature   = ageYears !== null && ageYears >= 5;

  const realizedPnl = sales.reduce((a, s) => a + s.pnl, 0);
  const totalDivs   = dividends.reduce((a, d) => a + d.amount, 0);

  return {
    openDate, detectedOpen, ageYears, mature,
    deposits, withdrawals, netDeposits: deposits - withdrawals,
    sales, dividends, lots, realizedPnl, totalDivs,
  };
}

// ── DEADLINE ENGINE ───────────────────────────────────────────────────────────
function buildDeadlines(ctoByYear, pea, tmi) {
  const deadlines = [];
  const yearsWithActivity = Object.keys(ctoByYear).map(Number).filter(y => y < YEAR);

  for (const yr of yearsWithActivity) {
    const y     = ctoByYear[yr];
    const dl    = taxDeadlines(yr);
    const taxPFU = y.taxPFU;
    const taxBar = y.taxBareme;
    const best   = taxPFU <= taxBar ? taxPFU : taxBar;
    const regime = taxPFU <= taxBar ? 'PFU 30%' : `Barème ${tmi}%`;
    const hasActivity = y.netPV !== 0 || y.divs > 0 || y.cnet !== 0;
    if (!hasActivity) continue;

    const decl = dl.declarationRevenu;
    const days = daysUntil(decl);

    // Déclaration revenus
    deadlines.push({
      id:      `decl_${yr}`,
      year:    yr,
      type:    'declaration',
      title:   `Déclaration des revenus ${yr}`,
      subtitle: `Formulaires 2042, 2074${y.cnet !== 0 ? ', 2086' : ''} — régime conseillé : ${regime}`,
      amount:  best,
      amountLabel: 'Impôt estimé',
      date:    decl,
      days,
      urgency: days < 0 ? 'overdue' : days < 30 ? 'urgent' : days < 90 ? 'soon' : 'ok',
      items: [
        y.netPV !== 0 && { label: 'PV nette actions/ETF', value: fmt(y.netPV), sign: y.netPV },
        y.divs  >  0  && { label: 'Dividendes bruts',     value: fmt(y.divs),  sign: 1 },
        y.cnet  !== 0 && { label: 'PV nette crypto',      value: fmt(y.cnet),  sign: y.cnet },
      ].filter(Boolean),
    });
  }

  // Current year preview (if we have data for YEAR)
  const cur = ctoByYear[YEAR];
  if (cur) {
    const dlCur = taxDeadlines(YEAR);
    const best  = Math.min(cur.taxPFU, cur.taxBareme);
    deadlines.push({
      id:      `preview_${YEAR}`,
      year:    YEAR,
      type:    'preview',
      title:   `Projection ${YEAR} (en cours)`,
      subtitle: 'Estimation provisoire sur l\'année fiscale en cours',
      amount:  best,
      amountLabel: 'Impôt provisionné',
      date:    dlCur.declarationRevenu,
      days:    daysUntil(dlCur.declarationRevenu),
      urgency: 'preview',
      items: [
        cur.netPV !== 0 && { label: 'PV nette à ce jour', value: fmt(cur.netPV), sign: cur.netPV },
        cur.divs  >  0  && { label: 'Dividendes',         value: fmt(cur.divs),  sign: 1 },
        cur.cnet  !== 0 && { label: 'PV crypto',          value: fmt(cur.cnet),  sign: cur.cnet },
      ].filter(Boolean),
    });
  }

  // PEA alert
  if (pea.openDate && !pea.mature && pea.ageYears !== null) {
    const yearsLeft = 5 - pea.ageYears;
    const maturityDate = new Date(new Date(pea.openDate).getTime() + 5 * 365.25 * 86400000);
    deadlines.push({
      id:      'pea_maturity',
      year:    maturityDate.getFullYear(),
      type:    'pea',
      title:   `Maturité PEA — exonération IR`,
      subtitle: `Votre PEA sera exonéré d'IR dans ${yearsLeft.toFixed(1)} ans`,
      amount:  null,
      amountLabel: null,
      date:    maturityDate,
      days:    daysUntil(maturityDate),
      urgency: 'info',
      items: [
        { label: 'Date ouverture PEA', value: pea.openDate },
        { label: 'Date maturité 5 ans', value: fmtDate(maturityDate) },
        { label: 'PV réalisées (info)', value: fmt(pea.realizedPnl), sign: pea.realizedPnl },
      ],
    });
  }

  return deadlines.sort((a, b) => {
    const order = { overdue: 0, urgent: 1, soon: 2, ok: 3, preview: 4, info: 5 };
    return (order[a.urgency] ?? 9) - (order[b.urgency] ?? 9);
  });
}

// ── EXPORT ────────────────────────────────────────────────────────────────────
async function exportCSV(rows, filename) {
  const csv = Papa.unparse(rows);
  if (window.electronAPI) {
    await window.electronAPI.saveCSV(filename, csv);
  } else {
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  }
}

// ── SORT HELPER ───────────────────────────────────────────────────────────────
class Sorter {
  constructor(data, defKey = 'date', defDir = 'desc') {
    this.raw    = data;
    this.key    = defKey;
    this.dir    = defDir;
    this._sort();
  }
  toggle(k) {
    if (this.key === k) this.dir = this.dir === 'asc' ? 'desc' : 'asc';
    else { this.key = k; this.dir = 'desc'; }
    this._sort();
  }
  _sort() {
    this.sorted = [...this.raw].sort((a, b) => {
      const av = a[this.key], bv = b[this.key];
      const c  = typeof av === 'number' ? av - bv : String(av || '').localeCompare(String(bv || ''));
      return this.dir === 'asc' ? c : -c;
    });
  }
  arrow(k) { return this.key === k ? (this.dir === 'asc' ? ' ↑' : ' ↓') : ''; }
}

// ── RENDER ENGINE (lightweight virtual-DOM-like) ──────────────────────────────
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class')    el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'data') Object.entries(v).forEach(([dk, dv]) => el.dataset[dk] = dv);
    else el.setAttribute(k, v);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

function mount(el, parent) {
  parent.innerHTML = '';
  parent.appendChild(el);
}

// ── UI ATOMS ─────────────────────────────────────────────────────────────────
function badge(text, color = 'gray') {
  const colors = {
    gray:   'bg-gray-800 text-gray-300',
    green:  'bg-green-900/40 text-green-400 border border-green-800',
    red:    'bg-red-900/40 text-red-400 border border-red-800',
    yellow: 'bg-yellow-900/40 text-yellow-400 border border-yellow-800',
    blue:   'bg-blue-900/40 text-blue-400 border border-blue-800',
    purple: 'bg-purple-900/40 text-purple-400 border border-purple-800',
  };
  return h('span', { class: `inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${colors[color] || colors.gray}` }, text);
}

function stat(label, value, sub, colorClass = 'text-white') {
  return h('div', { class: 'bg-gray-800/50 rounded-xl p-4 border border-gray-800' },
    h('div', { class: 'text-xs text-gray-500 mb-1' }, label),
    h('div', { class: `text-lg font-bold amount-hero ${colorClass}` }, value),
    sub ? h('div', { class: 'text-xs text-gray-500 mt-1' }, sub) : null,
  );
}

function card(title, ...children) {
  return h('div', { class: 'bg-gray-900 rounded-2xl border border-gray-800 overflow-hidden' },
    title ? h('div', { class: 'px-6 py-3 border-b border-gray-800 text-sm font-semibold text-gray-200' }, title) : null,
    h('div', { class: 'p-6' }, ...children),
  );
}

function tableWrap(...children) {
  return h('div', { class: 'overflow-x-auto' },
    h('table', { class: 'w-full border-collapse' }, ...children),
  );
}

function th(label, key, sorter, onClick) {
  const el = h('th', {
    class: 'px-4 py-2.5 text-left text-xs font-medium text-gray-400 uppercase tracking-wider whitespace-nowrap',
    'data-sort': key || '',
  }, label + (key && sorter ? sorter.arrow(key) : ''));
  if (onClick) el.addEventListener('click', onClick);
  return el;
}

function td(content, cls = '') {
  if (content instanceof HTMLElement) {
    const cell = h('td', { class: `px-4 py-2.5 text-sm ${cls}` });
    cell.appendChild(content);
    return cell;
  }
  return h('td', { class: `px-4 py-2.5 text-sm ${cls}` }, content ?? '');
}

function emptyRow(cols, msg = 'Aucune donnée') {
  return h('tr', {},
    h('td', { class: 'text-center py-10 text-gray-600 text-sm', colspan: String(cols) }, msg),
  );
}

// ── DEADLINE CARD ─────────────────────────────────────────────────────────────
function deadlineCard(dl) {
  const urgencyMap = {
    overdue: { cls: 'deadline-urgent pulse-red', icon: '🔴', badge: 'En retard !',      bc: 'red' },
    urgent:  { cls: 'deadline-urgent',           icon: '🟠', badge: `J-${dl.days}`,      bc: 'red' },
    soon:    { cls: 'deadline-soon',             icon: '🟡', badge: `Dans ${dl.days} j`, bc: 'yellow' },
    ok:      { cls: 'deadline-ok',               icon: '🟢', badge: `Dans ${dl.days} j`, bc: 'green' },
    preview: { cls: 'deadline-ok opacity-70',    icon: '📊', badge: 'Projection',         bc: 'blue' },
    info:    { cls: 'deadline-ok',               icon: 'ℹ️', badge: 'À anticiper',        bc: 'blue' },
  };
  const u = urgencyMap[dl.urgency] || urgencyMap.ok;

  const items = dl.items.map(it =>
    h('div', { class: 'flex justify-between items-center py-1.5 border-b border-gray-800/50 last:border-0' },
      h('span', { class: 'text-xs text-gray-400' }, it.label),
      h('span', { class: `text-sm font-semibold ${it.sign !== undefined ? clr(it.sign) : 'text-white'}` }, it.value),
    )
  );

  return h('div', { class: `rounded-2xl border p-5 ${u.cls}` },
    h('div', { class: 'flex items-start justify-between mb-4' },
      h('div', {},
        h('div', { class: 'flex items-center gap-2 mb-1' },
          h('span', {}, u.icon),
          badge(u.badge, u.bc),
        ),
        h('div', { class: 'text-base font-bold text-white' }, dl.title),
        h('div', { class: 'text-xs text-gray-400 mt-0.5' }, dl.subtitle),
      ),
      dl.amount !== null ? h('div', { class: 'text-right shrink-0 ml-4' },
        h('div', { class: 'text-xs text-gray-500 mb-0.5' }, dl.amountLabel),
        h('div', { class: `text-2xl font-black amount-hero ${dl.amount > 0 ? 'text-orange-400' : 'text-gray-500'}` },
          dl.amount > 0 ? fmt(dl.amount) : '—'),
      ) : null,
    ),
    h('div', { class: 'mb-4' }, ...items),
    h('div', { class: 'flex items-center gap-2 pt-1' },
      h('div', { class: 'text-xs text-gray-500' }, '📅 Date limite :'),
      h('div', { class: 'text-sm font-semibold text-white' }, fmtDate(dl.date)),
    ),
  );
}

// ── TAB: TABLEAU DE BORD ──────────────────────────────────────────────────────
function renderDashboard(container) {
  const cto  = calcCTO(state.transactions, state.tmi);
  const pea  = calcPEA(state.transactions, state.peaOpenDate);
  const dls  = buildDeadlines(cto.byYear, pea, state.tmi);
  const years = Object.keys(cto.byYear).map(Number).sort((a, b) => b - a);

  const totalTaxPFU = Object.values(cto.byYear).filter(y => y.year < YEAR).reduce((a, y) => a + y.taxPFU, 0);
  const totalTaxBar = Object.values(cto.byYear).filter(y => y.year < YEAR).reduce((a, y) => a + y.taxBareme, 0);
  const totalNetPV  = Object.values(cto.byYear).filter(y => y.year < YEAR).reduce((a, y) => a + y.netPV, 0);
  const bestTax     = Math.min(totalTaxPFU, totalTaxBar);

  const hasPEA = state.transactions.some(t => t.accountType === 'PEA');

  // Next deadline
  const next = dls.find(d => d.urgency !== 'preview' && d.urgency !== 'info' && d.amount > 0);

  const wrap = h('div', { class: 'space-y-6 fade-in' });

  // ── Hero banner: next action ──────────────────────────────────────────────
  if (next) {
    const heroUrgency = {
      overdue: { bg: 'bg-red-950 border-red-700',   text: 'text-red-300',    label: 'Action requise — en retard' },
      urgent:  { bg: 'bg-red-950/60 border-red-800', text: 'text-red-300',   label: `Urgent — ${next.days} jours restants` },
      soon:    { bg: 'bg-yellow-950/60 border-yellow-800', text: 'text-yellow-300', label: `Bientôt — ${next.days} jours` },
      ok:      { bg: 'bg-gray-900 border-gray-700',  text: 'text-green-400', label: `Dans ${next.days} jours` },
    };
    const h_ = heroUrgency[next.urgency] || heroUrgency.ok;

    wrap.appendChild(
      h('div', { class: `rounded-2xl border p-6 ${h_.bg}` },
        h('div', { class: 'flex flex-col md:flex-row md:items-center justify-between gap-4' },
          h('div', {},
            h('div', { class: `text-xs font-semibold uppercase tracking-widest mb-1 ${h_.text}` }, h_.label),
            h('div', { class: 'text-2xl font-black text-white mb-1' }, `Vous devez payer ${fmt(next.amount)}`),
            h('div', { class: 'text-sm text-gray-300' }, `${next.title} — échéance le `),
            h('div', { class: 'text-lg font-bold text-white mt-0.5' }, fmtDate(next.date)),
            h('div', { class: 'text-xs text-gray-400 mt-2' }, next.subtitle),
          ),
          h('div', { class: 'shrink-0 text-right' },
            h('div', { class: 'text-xs text-gray-500 mb-1' }, 'Régime optimal'),
            h('div', { class: 'text-sm font-semibold text-white' }, next.amount === next.days ? '—' : (cto.byYear[next.year]?.taxPFU <= cto.byYear[next.year]?.taxBareme ? 'PFU 30%' : `Barème ${state.tmi}%`)),
            h('div', { class: 'text-xs text-gray-500 mt-3 mb-1' }, 'Formulaire(s)'),
            h('div', { class: 'flex gap-1 justify-end flex-wrap' },
              badge('2042', 'gray'),
              cto.byYear[next.year]?.sales?.length > 0 ? badge('2074', 'blue') : null,
              cto.byYear[next.year]?.cryptoSales?.length > 0 ? badge('2086', 'purple') : null,
            ),
          ),
        ),
      )
    );
  }

  // ── KPIs globaux ─────────────────────────────────────────────────────────
  const kpiGrid = h('div', { class: 'grid grid-cols-2 md:grid-cols-4 gap-3' },
    stat('Impôt estimé (optimal)', fmt(bestTax), 'Toutes années clôturées', 'text-orange-400'),
    stat('PV nette totale',        fmt(totalNetPV), 'Actions/ETF CTO', clr(totalNetPV)),
    stat('Dividendes totaux',      fmt(Object.values(cto.byYear).reduce((a,y) => a + y.divs, 0)), 'Bruts CTO', 'text-blue-400'),
    hasPEA
      ? stat('Statut PEA', pea.mature ? '≥ 5 ans ✓' : `${(pea.ageYears || 0).toFixed(1)} ans`, pea.mature ? 'IR exonéré' : 'PFU si retrait', pea.mature ? 'text-green-400' : 'text-yellow-400')
      : stat('Années d\'activité', years.length, 'avec transactions fiscales'),
  );
  wrap.appendChild(kpiGrid);

  // ── Deadlines ─────────────────────────────────────────────────────────────
  if (dls.length) {
    const dlSection = h('div', {},
      h('div', { class: 'text-sm font-semibold text-gray-300 mb-3' }, '📅 Échéances fiscales'),
      h('div', { class: 'grid grid-cols-1 md:grid-cols-2 gap-4' },
        ...dls.map(deadlineCard),
      ),
    );
    wrap.appendChild(dlSection);
  }

  // ── Résumé annuel rapide ──────────────────────────────────────────────────
  if (years.length) {
    const tbl = tableWrap(
      h('thead', { class: 'border-b border-gray-800' },
        h('tr', {},
          th('Année'), th('PV nette'), th('Dividendes'), th('Crypto'), th('Impôt PFU'), th('Impôt barème'), th('Régime optimal'),
        ),
      ),
      h('tbody', { class: 'divide-y divide-gray-800/40' },
        ...years.map(yr => {
          const y = cto.byYear[yr];
          const best = y.taxPFU <= y.taxBareme ? 'PFU 30%' : `Barème ${state.tmi}%`;
          return h('tr', { class: 'hover:bg-gray-800/20' },
            td(String(yr), 'font-bold'),
            td(fmt(y.netPV), `font-semibold whitespace-nowrap ${clr(y.netPV)}`),
            td(fmt(y.divs),  'text-blue-400 whitespace-nowrap'),
            td(fmt(y.cnet),  `whitespace-nowrap ${clr(y.cnet)}`),
            td(fmt(y.taxPFU), 'text-orange-400 whitespace-nowrap'),
            td(fmt(y.taxBareme), 'text-orange-400 whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge(best, y.taxPFU <= y.taxBareme ? 'blue' : 'yellow')); return c; })(),
          );
        }),
        (() => {
          const row = h('tr', { class: 'bg-gray-800/30 border-t-2 border-gray-700 font-bold' },
            td('TOTAL', 'font-black text-white'),
            td(fmt(totalNetPV),  `font-bold whitespace-nowrap ${clr(totalNetPV)}`),
            td(fmt(Object.values(cto.byYear).reduce((a,y) => a+y.divs, 0)), 'text-blue-400 font-bold whitespace-nowrap'),
            td(fmt(Object.values(cto.byYear).reduce((a,y) => a+y.cnet, 0)), 'font-bold whitespace-nowrap'),
            td(fmt(totalTaxPFU), 'text-orange-400 font-bold whitespace-nowrap'),
            td(fmt(totalTaxBar), 'text-orange-400 font-bold whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge(totalTaxPFU <= totalTaxBar ? 'PFU 30%' : `Barème ${state.tmi}%`, totalTaxPFU <= totalTaxBar ? 'blue' : 'yellow')); return c; })(),
          );
          return row;
        })(),
      ),
    );
    wrap.appendChild(card('Récapitulatif par année — CTO', tbl));
  }

  mount(wrap, container);
}

// ── TAB: IMPORT ───────────────────────────────────────────────────────────────
function renderImport(container) {
  let dragging = false;

  const dropzone = h('div', {
    class: 'border-2 border-dashed rounded-2xl p-14 text-center transition-all cursor-pointer border-gray-800 hover:border-gray-600 hover:bg-gray-900/30',
  },
    h('div', { class: 'text-5xl mb-4' }, '📂'),
    h('div', { class: 'text-xl font-semibold text-gray-200 mb-1' }, 'Importer l\'export CSV Trade Republic'),
    h('div', { class: 'text-sm text-gray-500' }, 'Glisser-déposer ou cliquer pour sélectionner'),
    h('div', { class: 'text-xs text-gray-600 mt-2' }, 'Fichier → Exporter les données (CSV) dans l\'app Trade Republic'),
    state.transactions.length
      ? h('div', { class: 'mt-3 text-xs text-yellow-400 font-medium' }, `✓ ${state.transactions.length} transactions chargées — importer pour remplacer`)
      : null,
  );

  const errBox = h('div', { class: 'hidden bg-red-900/30 border border-red-700 rounded-xl p-4 text-red-300 text-sm' });

  function showError(msg) { errBox.textContent = msg; errBox.classList.remove('hidden'); }
  function process(text) {
    try {
      const txs = parseCSV(text);
      if (!txs.length) { showError('Aucune transaction trouvée. Vérifiez le format.'); return; }
      state.transactions = txs;
      state.activeTab    = 'tableau_bord';
      saveState();
      render();
    } catch(e) { showError('Erreur de parsing : ' + e.message); }
  }

  dropzone.addEventListener('click', async () => {
    if (window.electronAPI) {
      const text = await window.electronAPI.openCSV();
      if (text) process(text);
    } else {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.csv';
      input.onchange = e => {
        const f = e.target.files[0]; if (!f) return;
        const r = new FileReader();
        r.onload = ev => process(ev.target.result);
        r.readAsText(f, 'UTF-8');
      };
      input.click();
    }
  });

  dropzone.addEventListener('dragover',  e => { e.preventDefault(); dropzone.classList.add('border-yellow-400', 'bg-yellow-400/5'); });
  dropzone.addEventListener('dragleave', () => { dropzone.classList.remove('border-yellow-400', 'bg-yellow-400/5'); });
  dropzone.addEventListener('drop', e => {
    e.preventDefault(); dropzone.classList.remove('border-yellow-400', 'bg-yellow-400/5');
    const f = e.dataTransfer.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = ev => process(ev.target.result);
    r.readAsText(f, 'UTF-8');
  });

  const wrap = h('div', { class: 'space-y-5 max-w-2xl mx-auto fade-in' }, dropzone, errBox);

  // Import stats
  if (state.transactions.length) {
    const txs   = state.transactions;
    const dates = txs.map(t => t.date).filter(Boolean).sort();
    const accs  = [...new Set(txs.map(t => t.accountType))].filter(Boolean);
    const yrs   = [...new Set(txs.map(t => t.year).filter(Boolean))].sort();
    const types = [...new Set(txs.map(t => t.type))].filter(Boolean).sort();

    const statsCard = card('Données chargées',
      h('div', { class: 'grid grid-cols-2 gap-3 mb-5' },
        stat('Transactions', String(txs.length)),
        stat('Période', dates[0], `→ ${dates[dates.length - 1]}`),
      ),
      h('div', { class: 'space-y-4' },
        h('div', {},
          h('div', { class: 'text-xs text-gray-500 uppercase tracking-wider mb-2' }, 'Comptes'),
          h('div', { class: 'flex gap-2' }, ...accs.map(a => badge(a, a === 'PEA' ? 'green' : 'blue'))),
        ),
        h('div', {},
          h('div', { class: 'text-xs text-gray-500 uppercase tracking-wider mb-2' }, 'Années fiscales'),
          h('div', { class: 'flex gap-2 flex-wrap' }, ...yrs.map(y => badge(String(y)))),
        ),
        h('div', {},
          h('div', { class: 'text-xs text-gray-500 uppercase tracking-wider mb-2' }, 'Types de transactions'),
          h('div', { class: 'flex gap-2 flex-wrap' }, ...types.map(t => badge(t))),
        ),
      ),
    );
    wrap.appendChild(statsCard);
  }

  mount(wrap, container);
}

// ── TAB: CTO ──────────────────────────────────────────────────────────────────
let ctoSorters = {};
let ctoYear    = 'all';
let ctoView    = 'sales';

function renderCTO(container) {
  const result = calcCTO(state.transactions, state.tmi);
  const years  = Object.keys(result.byYear).map(Number).sort((a, b) => b - a);

  const getData = () => {
    if (ctoYear === 'all') {
      return {
        sales:       Object.values(result.byYear).flatMap(y => y.sales),
        dividends:   Object.values(result.byYear).flatMap(y => y.dividends),
        cryptoSales: Object.values(result.byYear).flatMap(y => y.cryptoSales),
      };
    }
    return result.byYear[ctoYear] || { sales:[], dividends:[], cryptoSales:[] };
  };

  const data = getData();

  if (!ctoSorters.sales || ctoSorters._year !== ctoYear) {
    ctoSorters = {
      _year:    ctoYear,
      sales:    new Sorter(data.sales,       'date'),
      dividends:new Sorter(data.dividends,   'date'),
      crypto:   new Sorter(data.cryptoSales, 'date'),
    };
  }

  const totals = (() => {
    const yrs = ctoYear === 'all' ? Object.values(result.byYear) : [result.byYear[ctoYear] || {}];
    return yrs.reduce((a, y) => ({
      netPV:    (a.netPV    || 0) + (y.netPV    || 0),
      divs:     (a.divs     || 0) + (y.divs     || 0),
      cnet:     (a.cnet     || 0) + (y.cnet     || 0),
      taxPFU:   (a.taxPFU   || 0) + (y.taxPFU   || 0),
      taxBareme:(a.taxBareme|| 0) + (y.taxBareme || 0),
    }), {});
  })();

  // Portfolio aggregation
  const portfolio = Object.entries(result.stockLots).reduce((arr, [sym, lots]) => {
    const totalShares = lots.reduce((s, l) => s + l.shares, 0);
    const totalCost   = lots.reduce((s, l) => s + l.shares * l.pps, 0);
    if (totalShares < 0.001) return arr;
    return [...arr, { symbol: sym, name: lots[0]?.name || '', shares: totalShares, pru: totalShares > 0 ? totalCost / totalShares : 0, totalCost }];
  }, []);

  const wrap = h('div', { class: 'space-y-5 fade-in' });

  // Controls
  const yearBtns = h('div', { class: 'flex gap-1.5 flex-wrap' });
  const makeYearBtn = (label, val) => {
    const btn = h('button', { class: 'px-3 py-1.5 rounded-lg text-sm font-medium transition-all' }, label);
    if (ctoYear === val) { btn.style.background = ACC; btn.style.color = '#111'; }
    else btn.className += ' text-gray-400 hover:text-white';
    btn.addEventListener('click', () => { ctoYear = val; ctoSorters = {}; renderCTO(container); });
    return btn;
  };
  yearBtns.appendChild(makeYearBtn('Tout', 'all'));
  years.forEach(y => yearBtns.appendChild(makeYearBtn(String(y), y)));

  const viewBtns = h('div', { class: 'flex gap-1 bg-gray-900 border border-gray-800 rounded-lg p-1' });
  [['sales','Cessions'],['dividends','Dividendes'],['crypto','Crypto'],['portfolio','Portefeuille']].forEach(([id, label]) => {
    const btn = h('button', { class: `px-3 py-1.5 rounded-md text-sm transition-all ${ctoView === id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}` }, label);
    btn.addEventListener('click', () => { ctoView = id; renderCTO(container); });
    viewBtns.appendChild(btn);
  });

  wrap.appendChild(h('div', { class: 'flex flex-wrap gap-3 items-start justify-between' }, yearBtns, viewBtns));

  // KPIs
  wrap.appendChild(h('div', { class: 'grid grid-cols-2 md:grid-cols-5 gap-3' },
    stat('PV nette actions/ETF',    fmt(totals.netPV),    undefined, clr(totals.netPV)),
    stat('Dividendes bruts',        fmt(totals.divs),     undefined, 'text-blue-400'),
    stat('PV nette crypto',         fmt(totals.cnet),     undefined, clr(totals.cnet)),
    stat('Impôt PFU 30%',           fmt(totals.taxPFU),   undefined, 'text-orange-400'),
    stat(`Impôt barème ${state.tmi}%`, fmt(totals.taxBareme), totals.taxPFU <= totals.taxBareme ? 'PFU optimal ✓' : 'Barème optimal ✓', 'text-orange-400'),
  ));

  // ── Sales ───────────────────────────────────────────────────────────────
  if (ctoView === 'sales') {
    const s = ctoSorters.sales;
    const mkTh = (label, key) => {
      const el = th(label, key, s);
      el.addEventListener('click', () => { s.toggle(key); renderCTO(container); });
      return el;
    };
    const exportBtn = h('button', { class: 'text-xs px-3 py-1.5 bg-gray-800 rounded-lg text-gray-400 hover:text-white hover:bg-gray-700 transition-colors mb-3 float-right' }, '⬇ Exporter CSV');
    exportBtn.addEventListener('click', () => exportCSV(
      s.sorted.map(s => ({ Date:s.date, Symbole:s.symbol, Nom:s.name, Titres:fmtN(s.shares), 'PRU €':fmtN(s.pru,2), 'Produit net €':s.netProceeds.toFixed(2), 'Coût revient €':s.costBasis.toFixed(2), 'PV_MV €':s.pnl.toFixed(2) })),
      `CTO_cessions_${ctoYear}.csv`
    ));

    const tbody = h('tbody', { class: 'divide-y divide-gray-800/40' },
      ...s.sorted.map(row => h('tr', { class: 'hover:bg-gray-800/20' },
        td(row.date, 'text-gray-400 whitespace-nowrap'),
        (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(h('div', { class: 'font-medium whitespace-nowrap' }, row.symbol)); c.appendChild(h('div', { class: 'text-xs text-gray-600 truncate max-w-[150px]' }, row.name)); return c; })(),
        td(fmtN(row.shares), 'whitespace-nowrap'),
        td(fmt(row.pru),         'whitespace-nowrap'),
        td(fmt(row.netProceeds), 'whitespace-nowrap'),
        td(fmt(row.costBasis),   'whitespace-nowrap'),
        td(fmt(row.pnl), `font-semibold whitespace-nowrap ${clr(row.pnl)}`),
        td(row.pnl > 0 ? fmt(row.pnl * 0.30) : '—', 'text-orange-400 whitespace-nowrap'),
        (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge(row.incomplete ? 'Partiel' : 'OK', row.incomplete ? 'yellow' : 'green')); return c; })(),
      )),
      !s.sorted.length ? emptyRow(9, 'Aucune cession') : null,
    );

    wrap.appendChild(card(`Cessions actions/ETF — ${data.sales.length} opérations`,
      exportBtn,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, mkTh('Date','date'), mkTh('Titre','symbol'), mkTh('Titres','shares'),
            mkTh('PRU €','pru'), mkTh('Produit net','netProceeds'), mkTh('Coût revient','costBasis'),
            mkTh('PV / MV','pnl'), th('Impôt PFU'), th('Statut')),
        ),
        tbody,
      ),
    ));
  }

  // ── Dividends ───────────────────────────────────────────────────────────
  if (ctoView === 'dividends') {
    const s = ctoSorters.dividends;
    const mkTh = (label, key) => { const el = th(label, key, s); el.addEventListener('click', () => { s.toggle(key); renderCTO(container); }); return el; };
    wrap.appendChild(card(`Dividendes — ${data.dividends.length} versements`,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, mkTh('Date','date'), mkTh('Titre','symbol'), mkTh('Montant brut','amount'), mkTh('Retenue source','tax'), th('Net perçu'), th('Impôt PFU 30%')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...s.sorted.map(d => h('tr', { class: 'hover:bg-gray-800/20' },
            td(d.date, 'text-gray-400 whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(h('div', { class: 'font-medium' }, d.symbol)); c.appendChild(h('div', { class: 'text-xs text-gray-600 truncate max-w-[150px]' }, d.name)); return c; })(),
            td(fmt(d.amount), 'text-blue-400 whitespace-nowrap'),
            td(d.tax !== 0 ? fmt(d.tax) : '—', 'text-red-400 whitespace-nowrap'),
            td(fmt(d.amount + d.tax), 'whitespace-nowrap'),
            td(fmt(d.amount * 0.30),  'text-orange-400 whitespace-nowrap'),
          )),
          !s.sorted.length ? emptyRow(6, 'Aucun dividende') : null,
        ),
      ),
    ));
  }

  // ── Crypto ──────────────────────────────────────────────────────────────
  if (ctoView === 'crypto') {
    const s = ctoSorters.crypto;
    const mkTh = (label, key) => { const el = th(label, key, s); el.addEventListener('click', () => { s.toggle(key); renderCTO(container); }); return el; };
    const warn = h('div', { class: 'bg-yellow-900/20 border border-yellow-800 rounded-xl p-3 mb-4 text-xs text-yellow-300 leading-relaxed' },
      '⚠️ Méthode légale française (art. 150 VH bis CGI) : la PV est calculée proportionnellement à la valeur du portefeuille global, pas par actif. Cet outil utilise FIFO par actif (approximation). Consultez un expert pour le formulaire 2086.');
    wrap.appendChild(card(`Cessions crypto — ${data.cryptoSales.length} opérations`,
      warn,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, mkTh('Date','date'), mkTh('Actif','symbol'), mkTh('Quantité','shares'),
            mkTh('PRU','pru'), mkTh('Produit net','netProceeds'), mkTh('PV / MV','pnl'), th('Flat tax 30%'), th('Franchise 305€')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...s.sorted.map(row => {
            const yrNet = result.byYear[row.year]?.cnet ?? row.pnl;
            const exo   = yrNet <= 305;
            return h('tr', { class: 'hover:bg-gray-800/20' },
              td(row.date, 'text-gray-400 whitespace-nowrap'),
              (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(h('div', { class: 'font-medium' }, row.symbol)); c.appendChild(h('div', { class: 'text-xs text-gray-600 truncate max-w-[130px]' }, row.name)); return c; })(),
              td(fmtN(row.shares, 6), 'whitespace-nowrap'),
              td(fmt(row.pru),         'whitespace-nowrap'),
              td(fmt(row.netProceeds), 'whitespace-nowrap'),
              td(fmt(row.pnl), `font-semibold whitespace-nowrap ${clr(row.pnl)}`),
              td(!exo && row.pnl > 0 ? fmt(row.pnl * 0.30) : '—', 'text-orange-400 whitespace-nowrap'),
              (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge(exo ? 'Exonéré' : 'Imposable', exo ? 'green' : 'gray')); return c; })(),
            );
          }),
          !s.sorted.length ? emptyRow(8, 'Aucune cession crypto') : null,
        ),
      ),
    ));
  }

  // ── Portfolio ────────────────────────────────────────────────────────────
  if (ctoView === 'portfolio') {
    wrap.appendChild(card('Portefeuille CTO actuel — lots FIFO restants',
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, th('Symbole'), th('Nom'), th('Titres'), th('PRU moyen'), th('Coût total')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...portfolio.map(p => h('tr', { class: 'hover:bg-gray-800/20' },
            td(p.symbol, 'font-semibold'),
            td(p.name,   'text-gray-400 truncate max-w-[200px]'),
            td(fmtN(p.shares), 'whitespace-nowrap'),
            td(fmt(p.pru),      'whitespace-nowrap'),
            td(fmt(p.totalCost),'whitespace-nowrap'),
          )),
          !portfolio.length ? emptyRow(5, 'Portefeuille vide') : null,
        ),
      ),
    ));
  }

  mount(wrap, container);
}

// ── TAB: PEA ──────────────────────────────────────────────────────────────────
let peaView = 'summary';

function renderPEA(container) {
  const pea   = calcPEA(state.transactions, state.peaOpenDate);
  const hasPEA = state.transactions.some(t => t.accountType === 'PEA');

  if (!hasPEA) {
    mount(h('div', { class: 'text-center text-gray-600 py-20 text-sm' }, 'Aucune transaction PEA dans le CSV.'), container);
    return;
  }

  const ss = new Sorter(pea.sales,    'date');
  const ds = new Sorter(pea.dividends,'date');
  const wrap = h('div', { class: 'space-y-5 fade-in' });

  // Settings
  const dateInput = h('input', {
    type: 'date',
    class: 'bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-yellow-500',
  });
  dateInput.value = state.peaOpenDate || pea.detectedOpen || '';
  dateInput.addEventListener('change', e => { state.peaOpenDate = e.target.value; saveState(); renderPEA(container); });

  wrap.appendChild(card('Paramètres PEA',
    h('div', { class: 'flex flex-wrap gap-6 items-start' },
      h('div', {},
        h('div', { class: 'text-xs text-gray-500 mb-1.5' }, 'Date d\'ouverture'),
        dateInput,
        !state.peaOpenDate && pea.detectedOpen ? h('div', { class: 'text-xs text-yellow-400 mt-1' }, `Auto-détectée : ${pea.detectedOpen}`) : null,
      ),
      h('div', { class: 'flex gap-3 flex-wrap' },
        stat('Âge du PEA', pea.ageYears ? `${pea.ageYears.toFixed(1)} ans` : '—', undefined, pea.mature ? 'text-green-400' : 'text-yellow-400'),
        stat('Statut fiscal', pea.mature ? '≥ 5 ans ✓' : '< 5 ans',
          pea.mature ? 'IR exonéré — PS 17,2% seulement' : 'PFU 30% si retrait/clôture',
          pea.mature ? 'text-green-400' : 'text-yellow-400'),
        stat('Versements nets', fmt(pea.netDeposits), `${fmt(pea.deposits)} versés / ${fmt(pea.withdrawals)} retirés`),
      ),
    ),
    pea.mature
      ? h('div', { class: 'mt-5 bg-green-900/20 border border-green-800 rounded-xl p-4 text-sm text-green-300' },
          '✓ PEA de plus de 5 ans. Les plus-values sont exonérées d\'IR. Seuls les prélèvements sociaux (17,2%) s\'appliquent à la sortie.')
      : pea.ageYears !== null
        ? h('div', { class: 'mt-5 bg-yellow-900/20 border border-yellow-800 rounded-xl p-4 text-sm text-yellow-300' },
            `⚠️ PEA de moins de 5 ans (${pea.ageYears.toFixed(1)} ans). Tout retrait partiel entraîne la clôture et l'imposition au PFU (30%) de la plus-value globale.`)
        : null,
  ));

  wrap.appendChild(h('div', { class: 'grid grid-cols-2 md:grid-cols-4 gap-3' },
    stat('PV réalisées (cumulé)',   fmt(pea.realizedPnl), 'Non imposées dans le PEA', clr(pea.realizedPnl)),
    stat('Dividendes (cumulé)',     fmt(pea.totalDivs),    'Exonérés d\'IR', 'text-green-400'),
    stat('Régime sortie IR',        pea.mature ? 'Exonéré' : 'PFU 12,8%', undefined, pea.mature ? 'text-green-400' : 'text-orange-400'),
    stat('Prélèvements sociaux',    '17,2%', 'Toujours dûs sur les gains', 'text-orange-400'),
  ));

  const viewBtns = h('div', { class: 'flex gap-1 bg-gray-900 border border-gray-800 rounded-lg p-1 w-fit' });
  [['summary','Par année'],['sales','Cessions'],['dividends','Dividendes']].forEach(([id, label]) => {
    const btn = h('button', { class: `px-3 py-1.5 rounded-md text-sm transition-all ${peaView === id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}` }, label);
    btn.addEventListener('click', () => { peaView = id; renderPEA(container); });
    viewBtns.appendChild(btn);
  });
  wrap.appendChild(viewBtns);

  if (peaView === 'summary') {
    const yearsData = Object.values(pea.byYear || {}).sort((a, b) => b.year - a.year);
    const info = h('div', { class: 'bg-blue-900/20 border border-blue-800 rounded-xl p-3 mb-4 text-xs text-blue-300 leading-relaxed' },
      'ℹ️ Dans un PEA, les gains ne sont pas imposés annuellement. Ce tableau est purement informatif. L\'imposition n\'intervient qu\'au retrait ou à la clôture.');
    wrap.appendChild(card('Récapitulatif annuel PEA', info,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, th('Année'), th('Cessions'), th('PV/MV'), th('Dividendes'), th('Fiscalité annuelle')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...yearsData.map(yr => h('tr', { class: 'hover:bg-gray-800/20' },
            td(String(yr.year), 'font-bold'),
            td(String(yr.sales.length)),
            td(fmt(yr.pnl), `font-semibold ${clr(yr.pnl)}`),
            td(fmt(yr.divs), 'text-blue-400'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge('Exonéré (PEA)', 'green')); return c; })(),
          )),
          !yearsData.length ? emptyRow(5) : null,
        ),
      ),
    ));
  }

  if (peaView === 'sales') {
    wrap.appendChild(card(`Cessions PEA — ${pea.sales.length} opérations`,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, th('Date'), th('Titre'), th('Titres'), th('PRU'), th('PV / MV'), th('Imposition')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...ss.sorted.map(s => h('tr', { class: 'hover:bg-gray-800/20' },
            td(s.date, 'text-gray-400 whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(h('div', { class:'font-medium'},s.symbol)); c.appendChild(h('div',{class:'text-xs text-gray-600 truncate max-w-[150px]'},s.name)); return c; })(),
            td(fmtN(s.shares), 'whitespace-nowrap'),
            td(fmt(s.pru),     'whitespace-nowrap'),
            td(fmt(s.pnl), `font-semibold ${clr(s.pnl)}`),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge('Exonéré (PEA)', 'green')); return c; })(),
          )),
          !ss.sorted.length ? emptyRow(6, 'Aucune cession') : null,
        ),
      ),
    ));
  }

  if (peaView === 'dividends') {
    wrap.appendChild(card(`Dividendes PEA — ${pea.dividends.length} versements`,
      tableWrap(
        h('thead', { class: 'border-b border-gray-800' },
          h('tr', {}, th('Date'), th('Titre'), th('Montant'), th('Fiscalité')),
        ),
        h('tbody', { class: 'divide-y divide-gray-800/40' },
          ...ds.sorted.map(d => h('tr', { class: 'hover:bg-gray-800/20' },
            td(d.date, 'text-gray-400 whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(h('div',{class:'font-medium'},d.symbol)); c.appendChild(h('div',{class:'text-xs text-gray-600 truncate max-w-[150px]'},d.name)); return c; })(),
            td(fmt(d.amount), 'text-green-400 whitespace-nowrap'),
            (() => { const c = h('td', { class: 'px-4 py-2.5' }); c.appendChild(badge('Exonéré IR (PEA)', 'green')); return c; })(),
          )),
          !ds.sorted.length ? emptyRow(4, 'Aucun dividende') : null,
        ),
      ),
    ));
  }

  mount(wrap, container);
}

// ── TAB: RÉSUMÉ ────────────────────────────────────────────────────────────────
function renderSummary(container) {
  const cto   = calcCTO(state.transactions, state.tmi);
  const pea   = calcPEA(state.transactions, state.peaOpenDate);
  const years = Object.keys(cto.byYear).map(Number).sort((a, b) => a - b);

  const T = Object.values(cto.byYear).reduce((a, y) => ({
    netPV:    (a.netPV     || 0) + y.netPV,
    divs:     (a.divs      || 0) + y.divs,
    cnet:     (a.cnet      || 0) + y.cnet,
    taxPFU:   (a.taxPFU    || 0) + y.taxPFU,
    taxBareme:(a.taxBareme || 0) + y.taxBareme,
    mv:       (a.mv        || 0) + y.mv,
  }), {});

  const wrap = h('div', { class: 'space-y-5 fade-in' });

  // TMI selector
  const tmiButtons = h('div', { class: 'flex gap-2 flex-wrap items-center' });
  [0, 11, 30, 41, 45].forEach(t => {
    const btn = h('button', { class: 'px-3 py-1.5 rounded-lg text-sm font-medium transition-all' }, `${t}%`);
    if (state.tmi === t) { btn.style.background = ACC; btn.style.color = '#111'; }
    else btn.className += ' text-gray-400 hover:text-white';
    btn.addEventListener('click', () => { state.tmi = t; saveState(); renderSummary(container); });
    tmiButtons.appendChild(btn);
  });
  const tmiInput = h('input', { type:'number', min:'0', max:'45', class:'w-16 bg-gray-800 border border-gray-700 rounded-lg px-2 py-1.5 text-sm text-center text-white focus:outline-none focus:border-yellow-500' });
  tmiInput.value = state.tmi;
  tmiInput.addEventListener('change', e => { state.tmi = Math.min(45, Math.max(0, parseInt(e.target.value) || 0)); saveState(); renderSummary(container); });
  tmiButtons.appendChild(tmiInput);

  const exportBtn = h('button', { class: 'text-sm px-4 py-2 bg-gray-800 rounded-lg text-gray-400 hover:text-white hover:bg-gray-700 transition-colors' }, '⬇ Exporter résumé CSV');
  exportBtn.addEventListener('click', () => exportCSV(
    years.map(yr => {
      const y = cto.byYear[yr];
      return { Année:yr, 'PV nette €':y.netPV.toFixed(2), 'MV €':y.mv.toFixed(2),
        'Dividendes €':y.divs.toFixed(2), 'Crypto PV nette €':y.cnet.toFixed(2),
        'Impôt PFU €':y.taxPFU.toFixed(2), [`Impôt barème ${state.tmi}% €`]:y.taxBareme.toFixed(2),
        'Régime optimal': y.taxPFU <= y.taxBareme ? 'PFU' : `Barème ${state.tmi}%`,
        'MV reportable €':y.carryMV < 0 ? y.carryMV.toFixed(2) : '0',
      };
    }),
    'Résumé_fiscal_TR.csv'
  ));

  wrap.appendChild(card('Tranche marginale d\'imposition (TMI)',
    h('div', { class: 'flex flex-wrap gap-4 items-end justify-between' },
      h('div', {},
        h('div', { class: 'text-xs text-gray-500 mb-2' }, 'Sélectionnez votre tranche pour comparer PFU vs barème progressif'),
        tmiButtons,
      ),
      exportBtn,
    ),
  ));

  // Global KPIs
  wrap.appendChild(h('div', { class: 'grid grid-cols-2 md:grid-cols-3 gap-3' },
    stat('PV nette totale CTO',             fmt(T.netPV),    undefined, clr(T.netPV)),
    stat('Dividendes totaux CTO',           fmt(T.divs),     undefined, 'text-blue-400'),
    stat('PV nette crypto CTO',             fmt(T.cnet),     undefined, clr(T.cnet)),
    stat('Impôt total (PFU 30%)',           fmt(T.taxPFU),   undefined, 'text-orange-400'),
    stat(`Impôt total (barème ${state.tmi}%)`, fmt(T.taxBareme), undefined, 'text-orange-400'),
    stat('Régime optimal', T.taxPFU <= T.taxBareme ? '✓ PFU 30%' : `✓ Barème ${state.tmi}%`,
      `Économie : ${fmt(Math.abs(T.taxPFU - T.taxBareme))}`, 'text-yellow-400'),
  ));

  // Year table
  wrap.appendChild(card('Récapitulatif par année fiscale — CTO',
    tableWrap(
      h('thead', { class: 'border-b border-gray-800' },
        h('tr', {}, th('Année'), th('PV nette'), th('MV'), th('Dividendes'), th('Crypto'), th('Impôt PFU'), th('Impôt barème'), th('Optimal'), th('MV reportable')),
      ),
      h('tbody', { class: 'divide-y divide-gray-800/40' },
        ...years.map(yr => {
          const y    = cto.byYear[yr];
          const best = y.taxPFU <= y.taxBareme ? 'PFU 30%' : `Barème ${state.tmi}%`;
          return h('tr', { class: 'hover:bg-gray-800/20' },
            td(String(yr), 'font-bold'),
            td(fmt(y.netPV), `font-semibold whitespace-nowrap ${clr(y.netPV)}`),
            td(y.mv < 0 ? fmt(y.mv) : '—', 'text-red-400 whitespace-nowrap'),
            td(fmt(y.divs),     'text-blue-400 whitespace-nowrap'),
            td(fmt(y.cnet),     `whitespace-nowrap ${clr(y.cnet)}`),
            td(fmt(y.taxPFU),   'text-orange-400 whitespace-nowrap'),
            td(fmt(y.taxBareme),'text-orange-400 whitespace-nowrap'),
            (() => { const c = h('td',{class:'px-4 py-2.5'}); c.appendChild(badge(best, y.taxPFU <= y.taxBareme ? 'blue' : 'yellow')); return c; })(),
            td(y.carryMV < 0 ? fmt(y.carryMV) : '—', 'text-red-400 whitespace-nowrap'),
          );
        }),
        !years.length ? emptyRow(9, 'Importez un CSV pour voir le résumé') : null,
        years.length ? h('tr', { class: 'bg-gray-800/20 border-t-2 border-gray-700' },
          td('TOTAL', 'font-black text-white'),
          td(fmt(T.netPV), `font-bold whitespace-nowrap ${clr(T.netPV)}`),
          td(T.mv < 0 ? fmt(T.mv) : '—', 'font-bold text-red-400 whitespace-nowrap'),
          td(fmt(T.divs), 'font-bold text-blue-400 whitespace-nowrap'),
          td(fmt(T.cnet), `font-bold whitespace-nowrap ${clr(T.cnet)}`),
          td(fmt(T.taxPFU),    'font-bold text-orange-400 whitespace-nowrap'),
          td(fmt(T.taxBareme), 'font-bold text-orange-400 whitespace-nowrap'),
          (() => { const c = h('td',{class:'px-4 py-2.5'}); c.appendChild(badge(T.taxPFU <= T.taxBareme ? 'PFU 30%' : `Barème ${state.tmi}%`, T.taxPFU <= T.taxBareme ? 'blue' : 'yellow')); return c; })(),
          td('—'),
        ) : null,
      ),
    ),
  ));

  // Barème breakdown
  if (state.tmi > 0) {
    const r = state.tmi / 100;
    const netPV  = Math.max(0, T.netPV);
    const rows = [
      ['PV nette imposable (après MV)', fmt(netPV), clr(netPV)],
      [`IR sur PV (TMI ${state.tmi}%)`, fmt(netPV * r), 'text-orange-400'],
      ['PS sur PV (17,2%)',             fmt(netPV * 0.172), 'text-orange-400'],
      ['Dividendes après abattement 40%', fmt(T.divs * 0.6), 'text-blue-400'],
      [`IR sur dividendes (${state.tmi}% × 60%)`, fmt(T.divs * 0.6 * r), 'text-orange-400'],
      ['PS sur dividendes (17,2%)',     fmt(T.divs * 0.172), 'text-orange-400'],
    ];
    wrap.appendChild(card(`Détail barème progressif — TMI ${state.tmi}%`,
      h('div', { class: 'grid grid-cols-1 gap-0 divide-y divide-gray-800' },
        ...rows.map(([label, value, color]) =>
          h('div', { class: 'flex justify-between items-center py-3' },
            h('span', { class: 'text-sm text-gray-400' }, label),
            h('span', { class: `text-sm font-semibold ${color}` }, value),
          )
        ),
        h('div', { class: 'flex justify-between items-center py-3 border-t-2 border-gray-700' },
          h('span', { class: 'text-base font-bold text-white' }, 'Total estimé (barème)'),
          h('span', { class: 'text-base font-bold text-orange-400' }, fmt(T.taxBareme)),
        ),
      ),
      h('p', { class: 'text-xs text-gray-600 mt-3' },
        'La CSG déductible (6,8%) est imputable sur le revenu imposable l\'année suivante — non intégrée ici.'),
    ));
  }

  // PEA
  if (state.transactions.some(t => t.accountType === 'PEA')) {
    wrap.appendChild(card('PEA — rappel',
      h('div', { class: 'grid grid-cols-2 md:grid-cols-4 gap-3 mb-4' },
        stat('PV réalisées (info)', fmt(pea.realizedPnl), undefined, clr(pea.realizedPnl)),
        stat('Dividendes (exonérés IR)', fmt(pea.totalDivs), undefined, 'text-green-400'),
        stat('Âge PEA', pea.ageYears ? `${pea.ageYears.toFixed(1)} ans` : '—', undefined, pea.mature ? 'text-green-400' : 'text-yellow-400'),
        stat('Taxe si retrait', pea.mature ? 'PS 17,2% seulement' : 'PFU 30%', undefined, pea.mature ? 'text-green-400' : 'text-orange-400'),
      ),
    ));
  }

  // Notes
  wrap.appendChild(card('Méthodologie & avertissements',
    h('div', { class: 'space-y-2 text-xs text-gray-500 leading-relaxed' },
      h('p', {}, '• ', h('strong',{class:'text-gray-400'},'PRU FIFO :'), ' frais d\'achat inclus dans le coût de revient, frais de vente déduits du produit net.'),
      h('p', {}, '• ', h('strong',{class:'text-gray-400'},'Moins-values :'), ' reportables 10 ans, imputables sur PV de même nature (actions ↔ actions, crypto ↔ crypto).'),
      h('p', {}, '• ', h('strong',{class:'text-gray-400'},'Option barème :'), ' globale pour l\'année, s\'applique à tous les revenus de capitaux mobiliers. CSG déductible non calculée.'),
      h('p', {}, '• ', h('strong',{class:'text-gray-400'},'Crypto (art. 150 VH bis CGI) :'), ' franchise 305€/an. La méthode légale calcule la PV proportionnellement au portefeuille global — FIFO ici est une approximation (formulaire 2086).'),
      h('p', {}, '• ', h('strong',{class:'text-gray-400'},'Cet outil est indicatif'),' et ne constitue pas un conseil fiscal. Vérifiez avec un professionnel avant votre déclaration.'),
    ),
  ));

  mount(wrap, container);
}

// ── MAIN RENDER ────────────────────────────────────────────────────────────────
function render() {
  const root = document.getElementById('root');
  root.innerHTML = '';

  const hasTxs = state.transactions.length > 0;

  // ── TITLEBAR / NAV ─────────────────────────────────────────────────────────
  const TABS = [
    { id:'import',       label:'📂 Import' },
    { id:'tableau_bord', label:'Tableau de bord' },
    { id:'cto',          label:'CTO' },
    { id:'pea',          label:'PEA' },
    { id:'summary',      label:'Résumé fiscal' },
  ];

  const nav   = h('nav', { class: 'flex gap-1 flex-1 overflow-x-auto' });
  TABS.forEach(tab => {
    const btn = h('button', {
      class: `px-3 py-1.5 rounded-lg text-sm font-medium transition-all whitespace-nowrap shrink-0 ${!hasTxs && tab.id !== 'import' ? 'opacity-25 cursor-not-allowed' : ''}`,
    }, tab.label);
    if (state.activeTab === tab.id) { btn.style.background = ACC; btn.style.color = '#111'; }
    else btn.className += ' text-gray-400 hover:text-white';
    if (!hasTxs && tab.id !== 'import') btn.setAttribute('disabled', '');
    btn.addEventListener('click', () => {
      if (!hasTxs && tab.id !== 'import') return;
      state.activeTab = tab.id;
      render();
    });
    nav.appendChild(btn);
  });

  const clearBtn = hasTxs ? (() => {
    const b = h('button', { class: 'shrink-0 text-xs text-gray-600 hover:text-red-400 transition-colors px-2 py-1' }, 'Effacer données');
    b.addEventListener('click', () => {
      if (confirm('Effacer toutes les données chargées ?')) {
        state.transactions = []; state.activeTab = 'import'; saveState(); render();
      }
    });
    return b;
  })() : null;

  const titlebar = h('header', {
    class: 'titlebar border-b border-gray-800 bg-gray-900/70 backdrop-blur-sm sticky top-0 z-20 flex items-center h-12 gap-4 px-4',
  },
    h('div', { class: 'flex items-center gap-2 shrink-0' },
      h('div', { class: 'w-6 h-6 rounded-full flex items-center justify-center text-gray-900 font-black text-xs shrink-0', style: { background: ACC } }, '€'),
      h('span', { class: 'text-sm font-semibold text-white hidden sm:block' },
        'Fiscal', h('span', { class: 'text-gray-500 font-normal' }, ' · Trade Republic')),
    ),
    nav,
    clearBtn,
  );

  // ── CONTENT ────────────────────────────────────────────────────────────────
  const content = h('main', { class: 'max-w-7xl mx-auto px-4 py-6 overflow-y-auto', style: { height: 'calc(100vh - 48px)' } });

  root.appendChild(titlebar);
  root.appendChild(content);

  if (state.activeTab === 'import')       renderImport(content);
  else if (state.activeTab === 'tableau_bord') renderDashboard(content);
  else if (state.activeTab === 'cto')     renderCTO(content);
  else if (state.activeTab === 'pea')     renderPEA(content);
  else if (state.activeTab === 'summary') renderSummary(content);
}

// ── BOOT ──────────────────────────────────────────────────────────────────────
loadState();
render();
