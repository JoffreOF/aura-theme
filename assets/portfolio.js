/**
 * Portfolio page (sections/portfolio.liquid).
 *
 * The signed-in customer's entries come from the app proxy (GET <proxy>/portfolio), the gold price and its history
 * from the shop metafields printed by Liquid. Everything on screen is computed here:
 *   value today = weight x today's 18k gram price, cost basis = what the entry snapshotted at purchase.
 * Money is exact (BigInt cents); only the chart uses plain numbers.
 * Nothing is stored in the browser. The functions before init() are plain and are tested in Node.
 */

// ---------- exact money ----------

/** "4.10" -> { n: 410n, scale: 2 }. Throws on anything that is not a plain non-negative decimal. */
export function parseDec(text) {
  const s = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('bad decimal');
  const [whole, frac = ''] = s.split('.');
  return { n: BigInt(whole + frac), scale: frac.length };
}

/** a x b in whole cents, rounded half up. */
export function productInCents(a, b) {
  const num = a.n * b.n * 100n;
  const den = 10n ** BigInt(a.scale + b.scale);
  return (num * 2n + den) / (2n * den);
}

export function formatMoney(cents, locale = 'en-US') {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const text = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(Number(abs) / 100);
  return negative ? `-${text}` : text;
}

/** "+$41.47" / "-$3.10" */
export function formatSigned(cents, locale = 'en-US') {
  return `${cents >= 0n ? '+' : ''}${formatMoney(cents, locale)}`;
}

export function formatPercent(part, whole) {
  if (whole === 0n) return '0.00%';
  const pct = (Number(part) / Number(whole)) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

/** Price per gram with at least 2 and at most 4 decimals: 100.9 micros -> "$100.90", 96.3629 -> "$96.3629". */
export function formatGramPrice(micros, locale = 'en-US') {
  const value = Number(micros) / 1_000_000;
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(value);
}

/** "4.00" -> "4.0", "0.8" -> "0.8", "4.125" -> "4.125": one decimal at least, trailing zeros trimmed after that. */
export function formatGrams(text) {
  const [whole, frac = ''] = String(text).split('.');
  const trimmed = frac.replace(/0+$/, '');
  return `${whole}.${trimmed === '' ? '0' : trimmed}`;
}

export function sumGrams(weights) {
  let micros = 0n;
  for (const w of weights) {
    const d = parseDec(w);
    micros += (d.n * 1_000_000n) / 10n ** BigInt(d.scale);
  }
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return formatGrams(frac ? `${whole}.${frac}` : `${whole}`);
}

// ---------- dates ----------

const LIMA = 'America/Lima';

/** The calendar date (YYYY-MM-DD) of an instant, in Lima time: the zone the store's daily price runs in. */
export function limaDate(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: LIMA, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

export function dateMs(date) {
  return Date.parse(`${date}T00:00:00Z`);
}

export function formatDate(date, locale = 'en-US', withYear = true) {
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(dateMs(date)));
}

const DAY = 86_400_000;
let chartCount = 0; // unique id for each chart's gradient (the page can redraw and show two charts)

/** Length of each range button in days. */
export const RANGE_DAYS = { '1w': 7, '1m': 30, '6m': 182, '1y': 365 };

/**
 * Which range buttons make sense: a range shows only when the first purchase is MORE than that many days ago
 * (1W after 7 days, 1M after 30, 6M after 182, 1Y after 365). 'All' shows with them. When the first purchase is
 * 7 days ago or less nothing is returned, so the whole button row is hidden.
 */
export function availableRanges(today, firstPurchase) {
  if (!firstPurchase) return [];
  const age = (dateMs(today) - dateMs(firstPurchase)) / DAY;
  const shown = Object.keys(RANGE_DAYS).filter((key) => age > RANGE_DAYS[key]);
  return shown.length ? [...shown, 'all'] : [];
}

/** First date shown for a range button, given today. 'all' starts at the first purchase. */
export function rangeStart(range, today, firstPurchase) {
  const days = RANGE_DAYS[range];
  if (!days) return firstPurchase;
  const start = new Date(dateMs(today) - days * DAY).toISOString().slice(0, 10);
  return start > firstPurchase ? start : firstPurchase;
}

// ---------- the entries ----------

/** Value today of an entry in cents. */
export function entryValue(entry, gramPrice) {
  return productInCents(parseDec(entry.weightG), parseDec(gramPrice));
}

export function totals(entries, gramPrice) {
  const active = entries.filter((e) => e.status === 'active');
  let value = 0n;
  let cost = 0n;
  for (const e of active) {
    value += entryValue(e, gramPrice);
    cost += BigInt(e.costBasisCents);
  }
  return { count: active.length, grams: sumGrams(active.map((e) => e.weightG)), value, cost, change: value - cost };
}

// ---------- the chart ----------

/** The 18k price on a date: the latest history point on or before it (the first point if the date is earlier). */
export function priceOn(history, date) {
  let found = null;
  for (const [d, p] of history) {
    if (d <= date) found = p;
    else break;
  }
  return found ?? (history.length ? history[0][1] : null);
}

/**
 * Value of the active entries over time, as points {date, value}. Each day is the sum, over the entries owned that
 * day, of weight x that day's price. A purchase date has two points (before and after) so the line steps up.
 * Markers are the purchases inside the window. Returns null without price history or entries.
 */
export function buildSeries({ entries, history, gramPrice, start, end }) {
  const active = entries.filter((e) => e.status === 'active').map((e) => ({ ...e, date: limaDate(e.addedAt), w: Number(e.weightG) }));
  if (!active.length || !history.length) return null;
  const first = active.map((e) => e.date).sort()[0];
  const from = start > first ? start : first;
  const current = Number(gramPrice);
  const priceAt = (d) => (d >= end ? current : priceOn(history, d));
  const owned = (d, inclusive) => active.filter((e) => (inclusive ? e.date <= d : e.date < d));
  const valueAt = (list, d) => list.reduce((sum, e) => sum + e.w * priceAt(d), 0);
  const costOf = (list) => list.reduce((sum, e) => sum + Number(e.costBasisCents) / 100, 0);

  const purchaseDates = [...new Set(active.map((e) => e.date))].filter((d) => d >= from && d <= end);
  const dates = new Set([from, end, ...purchaseDates, ...history.map(([d]) => d).filter((d) => d > from && d < end)]);
  const points = [];
  for (const d of [...dates].sort()) {
    const before = owned(d, false);
    const after = owned(d, true);
    if (before.length && purchaseDates.includes(d) && d !== from) points.push({ date: d, value: valueAt(before, d), cost: costOf(before) });
    points.push({ date: d, value: valueAt(after, d), cost: costOf(after) });
  }
  const markers = purchaseDates.map((d) => {
    const bought = active.filter((e) => e.date === d);
    return { date: d, value: valueAt(owned(d, true), d), entries: bought }; // on the line, where the step lands
  });
  return { points, markers, from, end };
}

/** y range: from zero for the portfolio (steps are new gold), or tightly around the line for one piece. */
export function yDomain(points, floor = 0) {
  const values = points.map((p) => p.value);
  const max = Math.max(...values);
  // Nothing has moved yet (every value the same): leave more room above, so the line sits near the middle.
  const flat = Math.min(...values) === max;
  if (floor === 0) return { min: 0, max: max * (flat ? 1.7 : 1.12) || 1 };
  const min = Math.min(...values, floor);
  const pad = Math.max((max - min) * 0.2, max * 0.01, 0.5);
  return { min: Math.max(0, min - pad), max: max + pad };
}

/** Where the points sit as percentages of the chart box, plus an SVG path for the line and the area. */
export function chartGeometry(points, domain, from, end) {
  const span = dateMs(end) - dateMs(from);
  // Everything happened on one day (a first purchase today): there is no time to spread the points over,
  // so draw one flat line across the whole width, with the marker at its start.
  const sameDay = span < DAY;
  const x = (d) => (sameDay ? 0 : ((dateMs(d) - dateMs(from)) / span) * 100);
  const y = (v) => 100 - ((v - domain.min) / (domain.max - domain.min)) * 100;
  const shown = sameDay && points.length === 1 ? [points[0], points[0]] : points;
  const coords = shown.map((p, i) => [sameDay ? (i / (shown.length - 1)) * 100 : x(p.date), y(p.value)]);
  const line = coords.map(([cx, cy], i) => `${i ? 'L' : 'M'}${cx.toFixed(3)} ${cy.toFixed(3)}`).join(' ');
  const area = `${line} L${coords[coords.length - 1][0].toFixed(3)} 100 L${coords[0][0].toFixed(3)} 100 Z`;
  return { x, y, line, area };
}

/**
 * The point under a finger or pointer: `fraction` is how far across the chart (0 = first day, 1 = today). It snaps to
 * the nearest point in time (a purchase day has two points, a step: the one after the purchase is used).
 * Returns null when everything happened on one day, because there is nothing to move along.
 */
export function pointAtFraction(series, fraction) {
  if (!series || !series.points.length) return null;
  const span = dateMs(series.end) - dateMs(series.from);
  if (span < DAY) return null;
  const target = dateMs(series.from) + Math.min(Math.max(fraction, 0), 1) * span;
  let best = 0;
  let bestDistance = Infinity;
  series.points.forEach((p, i) => {
    const distance = Math.abs(dateMs(p.date) - target);
    if (distance < bestDistance || (distance === bestDistance && p.date === series.points[best].date)) {
      bestDistance = distance;
      best = i;
    }
  });
  return series.points[best];
}

/**
 * Axis labels: the first and last date, and the start of each month in between (thinned to about five) when the
 * window is longer than two months; otherwise three evenly spaced days. `at` is a percentage of the width.
 */
export function axisTicks(from, end) {
  const a = dateMs(from);
  const b = dateMs(end);
  const edge = (date, at) => ({ date, at, kind: 'edge' });
  if (b <= a) return [edge(from, 0)];
  const out = [edge(from, 0), edge(end, 100)];
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  if ((b - a) / DAY > 62) {
    const months = [];
    const start = new Date(a);
    let cursor = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1);
    while (cursor < b) {
      months.push(cursor);
      const next = new Date(cursor);
      cursor = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
    }
    const stride = Math.max(1, Math.ceil(months.length / 5));
    months.forEach((ms, i) => {
      const at = ((ms - a) / (b - a)) * 100;
      if (i % stride === 0 && at >= 14 && at <= 76) out.push({ date: iso(ms), at, kind: 'month' });
    });
  } else {
    for (const at of [25, 50, 75]) out.push(edge(iso(a + ((b - a) * at) / 100), at));
  }
  return out.sort((x, y) => x.at - y.at);
}

// ---------- sample data for designing the page without orders ----------

function builtInSample() {
  const entry = (id, title, variant, category, weightG, micros, date, handle) => ({
    id, orderName: `#10${id}0`, title, variant, category, handle, image: null, weightG, purity: '18k', pricePerGramMicros: micros,
    costBasisCents: Number(productInCents(parseDec(weightG), parseDec(String(micros / 1_000_000)))),
    addedAt: `${date}T15:00:00Z`, status: 'active', statusUpdatedAt: null,
  });
  const anchors = [['2026-04-01', 97.9], ['2026-04-15', 98.4], ['2026-06-20', 100.9], ['2026-08-30', 102.7], ['2026-10-01', 104.57]];
  const history = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [d0, p0] = anchors[i];
    const [d1, p1] = anchors[i + 1];
    const days = (dateMs(d1) - dateMs(d0)) / DAY;
    for (let k = 0; k < days; k += 7) {
      history.push([new Date(dateMs(d0) + k * DAY).toISOString().slice(0, 10), Math.round((p0 + ((p1 - p0) * k) / days) * 100) / 100]);
    }
  }
  history.push(['2026-10-01', 104.57]);
  return {
    entries: [
      entry(1, 'Rolo chain bracelet', null, 'Bracelets', '4.1', 98_400_000, '2026-04-15', 'rolo-chain-bracelet'),
      entry(2, 'Spiral Marquise Ring', 'Size 6', 'Rings', '4.00', 100_900_000, '2026-06-20', 'spiral-marquise-ring'),
      entry(3, 'Halo studs', null, 'Earrings', '0.8', 102_700_000, '2026-08-30', 'halo-studs'),
    ],
    history,
    gramPrice: '104.57',
    updatedAt: '2026-10-01T15:00:00Z',
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A positive plain decimal, or null. */
function positiveDec(text) {
  try {
    const d = parseDec(String(text ?? ''));
    return d.n > 0n ? d : null;
  } catch {
    return null;
  }
}

/**
 * The sample portfolio for designing the page: the pieces typed into the section's sample blocks in the theme editor
 * (name, category, variant, photo, weight, price per gram, date, order number, status). A block with a missing or
 * unreadable value is ignored; with no usable block the three wireframe pieces are used. The price history is
 * drawn straight from each purchase price to today's sample price, so the chart agrees with the cost basis.
 */
export function sampleData(pieces = [], gramPrice = '104.57', today = limaDate(new Date().toISOString())) {
  const todayPrice = positiveDec(gramPrice) ? String(gramPrice).trim() : '104.57';
  const entries = [];
  for (const piece of pieces || []) {
    const weight = positiveDec(piece.weight);
    const price = positiveDec(piece.price);
    const date = String(piece.date ?? '').trim();
    if (!piece.title || !weight || !price || !DATE.test(date) || Number.isNaN(dateMs(date))) continue;
    entries.push({
      id: entries.length + 1,
      orderName: piece.orderName || null,
      title: piece.title,
      variant: piece.variant || null,
      category: piece.category || null,
      handle: null,
      image: piece.image || null,
      weightG: String(piece.weight).trim(),
      purity: '18k',
      pricePerGramMicros: Number((price.n * 1_000_000n) / 10n ** BigInt(price.scale)),
      costBasisCents: Number(productInCents(weight, price)),
      addedAt: `${date}T15:00:00Z`,
      status: piece.status === 'refunded' ? 'refunded' : 'active',
      statusUpdatedAt: null,
    });
  }
  if (!entries.length) return builtInSample();

  const anchors = new Map();
  for (const e of entries) anchors.set(limaDate(e.addedAt), e.pricePerGramMicros / 1_000_000);
  const sorted = [...anchors.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (sorted[sorted.length - 1][0] < today) sorted.push([today, Number(todayPrice)]);
  const history = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const [d0, p0] = sorted[i];
    const [d1, p1] = sorted[i + 1];
    const days = (dateMs(d1) - dateMs(d0)) / DAY;
    for (let k = 0; k < days; k += 7) {
      history.push([new Date(dateMs(d0) + k * DAY).toISOString().slice(0, 10), Math.round((p0 + ((p1 - p0) * k) / days) * 100) / 100]);
    }
  }
  history.push([sorted[sorted.length - 1][0], sorted[sorted.length - 1][1]]);
  return { entries, history, gramPrice: todayPrice, updatedAt: `${today}T15:00:00Z` };
}

// ---------- the page ----------

const fmt = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => (key in values ? String(values[key]) : `{${key}}`));

/** A round step for the price axis (1, 2, 2.5, 5 x 10^n). */
function niceStep(rough) {
  if (!(rough > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const f = rough / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}

/** Axis label: "$1.2k", "$950". */
const shortMoney = (v) => (v >= 1000 ? `$${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : `$${Math.round(v)}`);

/** Gold weights with one decimal (client 2026-12-01): "5.6", "4.2". */
const oneDecimal = (text) => Number(text).toFixed(1);

/**
 * Pieces numbered by purchase order (oldest = 1), the same numbers on the chart markers, the table and the piece page.
 * Several pieces bought together keep the order of their ids.
 */
export function pieceNumbers(entries) {
  const active = entries.filter((e) => e.status === 'active');
  const sorted = [...active].sort((a, b) => a.addedAt.localeCompare(b.addedAt) || Number(a.id) - Number(b.id));
  return new Map(sorted.map((e, i) => [String(e.id), i + 1]));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Product images come from Shopify's CDN; anything else is ignored. */
export function imageUrl(url, width) {
  try {
    // The theme's image_url filter gives protocol-relative links ("//cdn.shopify.com/..."); the app proxy gives https ones.
    const u = new URL(String(url).startsWith('//') ? `https:${url}` : url);
    if (u.protocol !== 'https:' || !u.hostname.endsWith('shopify.com')) return null;
    u.searchParams.set('width', String(width));
    return u.toString();
  } catch {
    return null;
  }
}

function init(root) {
  const config = JSON.parse(root.querySelector('script[data-config]').textContent);
  const decode = (text) => {
    const area = document.createElement('textarea');
    area.innerHTML = text;
    return area.value;
  };
  for (const key of Object.keys(config.strings)) config.strings[key] = decode(config.strings[key]);
  const t = config.strings;
  const locale = config.locale || 'en-US';
  const $ = (selector, scope = root) => scope.querySelector(selector);
  const $$ = (selector, scope = root) => [...scope.querySelectorAll(selector)];

  const views = { loading: $('[data-loading]'), error: $('[data-error]'), empty: $('[data-empty]'), dashboard: $('[data-dashboard]'), piece: $('[data-piece]') };
  const show = (name, message) => {
    for (const [key, node] of Object.entries(views)) if (node) node.hidden = key !== name;
    if (name === 'error' && views.error) views.error.textContent = message || t.error;
  };

  const today = limaDate(new Date().toISOString());
  const pieceId = new URLSearchParams(window.location.search).get('piece');
  const pieceUrl = (id, number) => `${window.location.pathname}?piece=${encodeURIComponent(id)}${number ? `&n=${number}` : ''}`;

  async function load() {
    if (config.preview) return { ok: true, ...sampleData(config.sample, config.sampleGramPrice) };
    try {
      const query = pieceId && /^\d+$/.test(pieceId) ? `?piece=${pieceId}` : '';
      const response = await fetch(`${config.proxy}/portfolio${query}`, { headers: { Accept: 'application/json' } });
      if (!response.ok) return { ok: false, reason: 'unavailable' };
      const body = await response.json();
      return body.ok ? { ...body, history: config.history, gramPrice: config.gramPrice, updatedAt: config.updatedAt } : body;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  // ---- chart ----
  function drawChart(view, series, { floor = 0, costLine = null, numbers = null, focus = null } = {}) {
    const box = $('[data-chart]', view);
    const axis = $('[data-axis]', view);
    box.textContent = '';
    axis.textContent = '';
    if (!series) {
      box.append(el('p', 'pf-chart__empty', t.noChart));
      return;
    }
    const domain = yDomain(series.points, costLine !== null ? costLine / 100 : floor);
    const geo = chartGeometry(series.points, domain, series.from, series.end);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'pf-chart__svg');
    svg.setAttribute('aria-hidden', 'true');
    for (const at of [20, 40, 60, 80]) {
      const grid = document.createElementNS(NS, 'line');
      grid.setAttribute('x1', '0'); grid.setAttribute('x2', '100'); grid.setAttribute('y1', String(at)); grid.setAttribute('y2', String(at));
      grid.setAttribute('class', 'pf-chart__grid');
      svg.append(grid);
    }
    // The area under the line fades from the line colour at the top to nothing at the bottom (stop colours in the CSS)
    const gradientId = `pf-grad-${(chartCount += 1)}`;
    const defs = document.createElementNS(NS, 'defs');
    const gradient = document.createElementNS(NS, 'linearGradient');
    gradient.setAttribute('id', gradientId);
    gradient.setAttribute('x1', '0'); gradient.setAttribute('y1', '0'); gradient.setAttribute('x2', '0'); gradient.setAttribute('y2', '1');
    for (const [offset, cls] of [['0', 'pf-grad-top'], ['1', 'pf-grad-bottom']]) {
      const stop = document.createElementNS(NS, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('class', cls);
      gradient.append(stop);
    }
    defs.append(gradient);
    svg.prepend(defs);
    const area = document.createElementNS(NS, 'path');
    area.setAttribute('d', geo.area); area.setAttribute('class', 'pf-chart__area');
    area.style.fill = `url(#${gradientId})`;
    const line = document.createElementNS(NS, 'path');
    line.setAttribute('d', geo.line); line.setAttribute('class', 'pf-chart__line');
    svg.append(area, line);
    // Cost basis over time (dashed): it steps up with each purchase. Whole portfolio only; one piece has a flat line.
    if (costLine === null && series.points.some((p) => p.cost)) {
      const costPath = document.createElementNS(NS, 'path');
      costPath.setAttribute('d', series.points.map((p, i) => `${i ? 'L' : 'M'}${geo.x(p.date).toFixed(3)} ${geo.y(p.cost).toFixed(3)}`).join(' '));
      costPath.setAttribute('class', 'pf-chart__cost pf-chart__cost-line');
      svg.append(costPath);
    }
    // A piece picked in the table: its own value from its purchase day, drawn over the portfolio line.
    if (focus && focus.points.length) {
      const fl = focus.points.map((p, i) => `${i ? 'L' : 'M'}${geo.x(p.date).toFixed(3)} ${geo.y(p.value).toFixed(3)}`).join(' ');
      const fFirst = focus.points[0];
      const fLast = focus.points[focus.points.length - 1];
      const focusArea = document.createElementNS(NS, 'path');
      focusArea.setAttribute('d', `${fl} L${geo.x(fLast.date).toFixed(3)} 100 L${geo.x(fFirst.date).toFixed(3)} 100 Z`);
      focusArea.setAttribute('class', 'pf-chart__focus-area');
      const focusLine = document.createElementNS(NS, 'path');
      focusLine.setAttribute('d', fl);
      focusLine.setAttribute('class', 'pf-chart__focus');
      svg.append(focusArea, focusLine);
      line.classList.add('is-dim');
    }
    if (costLine !== null) {
      const cost = document.createElementNS(NS, 'line');
      const cy = geo.y(costLine / 100);
      cost.setAttribute('x1', '0'); cost.setAttribute('x2', '100'); cost.setAttribute('y1', String(cy)); cost.setAttribute('y2', String(cy));
      cost.setAttribute('class', 'pf-chart__cost');
      svg.append(cost);
    }
    box.append(svg);

    // Price axis on the right, and the latest value in a tag at the end of the line (labels the tag would cover are left out).
    const lastPoint = series.points[series.points.length - 1];
    const tagAt = geo.y(lastPoint.value);
    const yaxis = el('div', 'pf-yaxis');
    yaxis.setAttribute('aria-hidden', 'true');
    const step = niceStep((domain.max - domain.min) / 4);
    for (let v = Math.ceil(domain.min / step - 1e-9) * step; v <= domain.max + 1e-9; v += step) {
      const at = geo.y(v);
      if (Math.abs(at - tagAt) < 7) continue;
      const label = el('span', '', shortMoney(v));
      label.style.top = `${at}%`;
      yaxis.append(label);
    }
    const valueTag = el('span', 'pf-valuetag', `$${Math.round(lastPoint.value).toLocaleString('en-US')}`);
    valueTag.style.top = `${tagAt}%`;
    valueTag.setAttribute('aria-hidden', 'true');
    box.append(yaxis, valueTag);

    // Read-out: slide a finger (or the mouse) anywhere over the chart; a line and a dot follow it, and a card says
    // what the portfolio was worth that day. Mouse: goes away when the pointer leaves. Touch: stays where the
    // finger stopped, until the next touch on the chart. The surface sits under the purchase markers, so they still work.
    const surface = el('div', 'pf-chart__surface');
    const cursor = el('div', 'pf-cursor');
    const dot = el('div', 'pf-dot');
    const readout = el('div', 'pf-readout');
    cursor.hidden = true;
    dot.hidden = true;
    readout.hidden = true;
    box.append(surface, cursor, dot, readout);
    const hideReadout = () => {
      cursor.hidden = true;
      dot.hidden = true;
      readout.hidden = true;
    };
    const showReadout = (clientX) => {
      const rect = box.getBoundingClientRect();
      if (!rect.width) return;
      const point = pointAtFraction(series, (clientX - rect.left) / rect.width);
      if (!point) return;
      const px = (geo.x(point.date) / 100) * rect.width;
      const py = (geo.y(point.value) / 100) * rect.height;
      cursor.style.left = `${px}px`;
      dot.style.left = `${px}px`;
      dot.style.top = `${py}px`;
      cursor.hidden = false;
      dot.hidden = false;
      const value = BigInt(Math.round(point.value * 100));
      const cost = BigInt(Math.round((point.cost ?? 0) * 100));
      readout.textContent = '';
      readout.append(el('span', 'pf-readout__date', formatDate(point.date, locale)), el('strong', 'pf-readout__value', formatMoney(value, locale)));
      if (cost > 0n && t.readoutChange) {
        readout.append(el('span', 'pf-readout__change', fmt(t.readoutChange, { change: formatSigned(value - cost, locale), percent: formatPercent(value - cost, cost) })));
      }
      readout.hidden = false;
      const w = readout.offsetWidth;
      readout.style.left = `${Math.min(Math.max(px - w / 2, 0), Math.max(rect.width - w, 0))}px`;
      // Above the dot; when the line is too near the top of the chart for that, below it.
      const above = py - readout.offsetHeight - 14;
      readout.style.top = `${above >= 0 ? above : Math.min(py + 14, Math.max(rect.height - readout.offsetHeight, 0))}px`;
    };
    surface.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') {
        try {
          surface.setPointerCapture(e.pointerId);
        } catch (error) {
          /* the read-out still follows while the finger is on the chart */
        }
      }
      showReadout(e.clientX);
    });
    surface.addEventListener('pointermove', (e) => showReadout(e.clientX));
    const mouseOnly = (handler) => (e) => {
      if (e.pointerType !== 'touch') handler(e);
    };
    surface.addEventListener('pointerleave', mouseOnly(hideReadout));
    surface.addEventListener('pointercancel', mouseOnly(hideReadout));

    const tip = el('div', 'pf-tip');
    tip.hidden = true;
    for (const marker of series.markers) {
      const button = el('a', 'pf-marker');
      const first = marker.entries[0];
      const label = marker.entries.length === 1 ? first.title : fmt(t.piecesMany, { count: marker.entries.length });
      const added = formatMoney(marker.entries.reduce((s, e) => s + BigInt(e.costBasisCents), 0n), locale);
      button.style.left = `${geo.x(marker.date)}%`;
      button.style.top = `${geo.y(marker.value)}%`;
      const nums = numbers ? marker.entries.map((e) => numbers.get(String(e.id))).filter(Boolean).sort((a, b) => a - b) : [];
      if (nums.length) {
        button.classList.add('pf-marker--num');
        button.textContent = nums.length === 1 ? String(nums[0]) : `${nums[0]}+`;
      }
      const drop = el('span', 'pf-drop');
      drop.style.left = `${geo.x(marker.date)}%`;
      drop.style.top = `${geo.y(marker.value)}%`;
      box.append(drop);
      button.setAttribute('aria-label', `${formatDate(marker.date, locale)} · ${label} · ${fmt(t.goldAdded, { amount: added })}`);
      if (!pieceId) button.href = pieceUrl(first.id, numbers?.get(String(first.id)));
      const showTip = () => {
        tip.textContent = '';
        const thumb = el('span', 'pf-tip__thumb');
        const src = first.image && imageUrl(first.image, 80);
        if (src) {
          const img = document.createElement('img');
          img.src = src; img.alt = ''; img.width = 40; img.height = 40;
          thumb.append(img);
        }
        const text = el('span', 'pf-tip__text');
        text.append(el('strong', '', `${formatDate(marker.date, locale, false)} · ${label}`), el('span', '', fmt(t.goldAdded, { amount: `+${added}` })));
        tip.append(thumb, text);
        tip.style.left = `${Math.min(Math.max(geo.x(marker.date), 18), 82)}%`;
        tip.style.top = `${geo.y(marker.value)}%`;
        tip.hidden = false;
      };
      button.addEventListener('mouseenter', () => {
        hideReadout();
        showTip();
      });
      button.addEventListener('focus', () => {
        hideReadout();
        showTip();
      });
      button.addEventListener('mouseleave', () => (tip.hidden = true));
      button.addEventListener('blur', () => (tip.hidden = true));
      box.append(button);
    }
    box.append(tip);

    const long = dateMs(series.end) - dateMs(series.from) > 400 * DAY;
    for (const tick of axisTicks(series.from, series.end)) {
      const text =
        tick.kind === 'month'
          ? new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'short', ...(long ? { year: '2-digit' } : {}) }).format(new Date(dateMs(tick.date)))
          : formatDate(tick.date, locale, long);
      const label = el('span', '', text);
      label.style.left = `${tick.at}%`;
      axis.append(label);
    }
  }

  /** Wires the range buttons. Only ranges the first purchase is old enough for are shown; none: the whole row is hidden. */
  function bindRanges(view, onChange, firstPurchase) {
    const buttons = $$('[data-range]', view);
    const available = availableRanges(today, firstPurchase);
    const row = $('.pf-ranges', view);
    if (row) row.hidden = !available.length;
    for (const b of buttons) b.hidden = !available.includes(b.dataset.range);
    const select = (range) => {
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.range === range));
      onChange(range);
    };
    for (const b of buttons) b.addEventListener('click', () => select(b.dataset.range));
    const wanted = config.defaultRange || 'all';
    select(available.includes(wanted) ? wanted : 'all');
  }

  // ---- dashboard ----
  function renderDashboard(data) {
    const view = views.dashboard;
    const gram = data.gramPrice;
    const sums = totals(data.entries, gram);
    $('[data-card-value]', view).textContent = formatMoney(sums.value, locale);
    $('[data-card-value-sub]', view).textContent = fmt(sums.count === 1 ? t.cardValueSubOne : t.cardValueSub, { grams: sums.grams, count: sums.count });
    $('[data-card-cost]', view).textContent = formatMoney(sums.cost, locale);
    $('[data-card-change]', view).textContent = formatSigned(sums.change, locale);
    $('[data-card-change-sub]', view).textContent = fmt(t.cardChangeSub, { percent: formatPercent(sums.change, sums.cost) });
    $('[data-card-change]', view).classList.toggle('is-negative', sums.change < 0n);

    const history = data.history || [];
    const active = data.entries.filter((e) => e.status === 'active');
    const firstPurchase = active.map((e) => limaDate(e.addedAt)).sort()[0];
    const numbers = pieceNumbers(data.entries);
    markedToMarket(data);

    // Chart, with an optional piece picked in the table drawn over it ("Showing: ..." with a button to show all again).
    let range = 'all';
    let focusId = null;
    const focusBox = $('[data-focus]', view);
    const draw = () => {
      const series = firstPurchase && history.length ? buildSeries({ entries: data.entries, history, gramPrice: gram, start: rangeStart(range, today, firstPurchase), end: today }) : null;
      const picked = focusId ? active.find((e) => String(e.id) === focusId) : null;
      const focus = series && picked ? buildSeries({ entries: [picked], history, gramPrice: gram, start: series.from, end: today }) : null;
      drawChart(view, series, { numbers, focus });
      if (focusBox) {
        focusBox.hidden = !picked;
        const title = $('[data-focus-title]', focusBox);
        if (title && picked) title.textContent = fmt(t.showing, { title: picked.title });
      }
      for (const row of $$('[data-entry]', view)) row.classList.toggle('is-on', row.dataset.entry === focusId);
    };
    const pick = (id) => {
      focusId = focusId === id ? null : id;
      draw();
    };
    $('[data-focus-clear]', view)?.addEventListener('click', () => pick(focusId));
    bindRanges(view, (chosen) => {
      range = chosen;
      draw();
    }, firstPurchase);

    // table of pieces, laid out like the client's "My jewelry collection" (2026-12-01): photo with its number, piece,
    // bought, 18k gold (1 decimal), cost basis, gold value today with the change, a small since-purchase line,
    // Request buyback, and a Total row. Click a row (not its links) to show that piece on the chart.
    const body = $('[data-pieces]', view);
    body.textContent = '';
    let gramsTotal = 0;
    for (const e of [...active].sort((a, b) => b.addedAt.localeCompare(a.addedAt))) {
      const id = String(e.id);
      const number = numbers.get(id);
      const value = entryValue(e, gram);
      const cost = BigInt(e.costBasisCents);
      const change = value - cost;
      gramsTotal += Number(e.weightG);
      const row = el('div', 'pf-hr pf-it');
      row.dataset.entry = id;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', fmt(t.showing, { title: e.title }));
      const thumb = el('div', 'pf-th');
      const src = e.image && imageUrl(e.image, 160);
      if (src) {
        const img = document.createElement('img');
        img.src = src; img.alt = ''; img.loading = 'lazy'; img.width = 60; img.height = 60;
        thumb.append(img);
      }
      thumb.append(el('span', 'pf-nb', String(number)));
      const name = el('div', 'pf-nm');
      const link = el('a', 'pf-nm__link', e.title);
      link.href = pieceUrl(e.id, number);
      name.append(link);
      const sub = [e.category, e.variant].filter(Boolean).join(' · ');
      if (sub) name.append(el('small', '', sub));
      const cell = (label, text, extra) => {
        const node = el('div', `pf-c ${extra || ''}`.trim(), text);
        node.dataset.l = label;
        return node;
      };
      const valueCell = cell(t.thValue, undefined, 'pf-c--value');
      valueCell.append(el('b', '', formatMoney(value, locale)), el('small', change < 0n ? 'pf-chg is-negative' : 'pf-chg', `${formatSigned(change, locale)} · ${formatPercent(change, cost)}`));
      const actions = el('div', 'pf-act');
      const buyback = buybackLink(e);
      buyback.className = 'pf-bb';
      actions.append(buyback);
      row.append(thumb, name, cell(t.thBought, formatDate(limaDate(e.addedAt), locale)), cell(t.thGold, `${oneDecimal(e.weightG)} g`), cell(t.thCost, formatMoney(cost, locale)), valueCell, sparkline(e, history, gram), actions);
      row.addEventListener('click', (event) => {
        if (!event.target.closest('a')) pick(id);
      });
      row.addEventListener('keydown', (event) => {
        if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          pick(id);
        }
      });
      body.append(row);
    }
    const total = $('[data-total]', view);
    if (total) {
      total.textContent = '';
      const valueTotal = el('span');
      valueTotal.append(el('b', '', formatMoney(sums.value, locale)), el('small', sums.change < 0n ? 'pf-chg is-negative' : 'pf-chg', `${formatSigned(sums.change, locale)} · ${formatPercent(sums.change, sums.cost)}`));
      total.append(el('span', 'pf-lbl', t.total), el('span'), el('span', '', `${gramsTotal.toFixed(1)} g`), el('span', '', formatMoney(sums.cost, locale)), valueTotal, el('span'), el('span'));
    }
    draw();

    // history tab: purchases and refunds, newest first
    const log = $('[data-history]', view);
    log.textContent = '';
    for (const e of [...data.entries].sort((a, b) => b.addedAt.localeCompare(a.addedAt))) {
      const item = el('li', 'pf-log__item');
      item.append(
        el('span', 'pf-log__date', formatDate(limaDate(e.addedAt), locale)),
        el('span', 'pf-log__what', `${t.purchased} · ${e.title}${e.orderName ? ` (${fmt(t.rowOrderValue, { order: e.orderName })})` : ''}`),
        el('span', 'pf-log__amount', formatMoney(BigInt(e.costBasisCents), locale)),
      );
      if (e.status === 'refunded') {
        item.classList.add('is-refunded');
        item.append(el('span', 'pf-log__tag', t.refunded));
      }
      log.append(item);
    }

    for (const tab of $$('[data-tab]', view)) {
      tab.addEventListener('click', () => {
        for (const other of $$('[data-tab]', view)) other.setAttribute('aria-selected', String(other === tab));
        $('[data-panel="pieces"]', view).hidden = tab.dataset.tab !== 'pieces';
        $('[data-panel="history"]', view).hidden = tab.dataset.tab !== 'history';
      });
    }
    footnote(view, data);
    show('dashboard');
  }

  /** "Marked to market · Tue, Dec 1 · 10:00 AM": the day of the last gold fix, under the page title. */
  function markedToMarket(data) {
    const node = $('[data-mtm]');
    if (!node || !t.markedToMarket) return;
    const day = data.updatedAt ? limaDate(data.updatedAt) : today;
    const text = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(dateMs(day)));
    node.textContent = fmt(t.markedToMarket, { date: text });
    node.hidden = false;
  }

  /** Since purchase: the piece's gold value from its purchase day to today (about 48 points), green up, red down. */
  function sparkline(entry, history, gram) {
    const from = limaDate(entry.addedAt);
    const values = [priceOn(history, from), ...history.filter(([d]) => d > from && d < today).map(([, p]) => p), Number(gram)].filter((v) => v != null);
    const every = Math.max(1, Math.floor(values.length / 48));
    const kept = values.filter((_, i) => i % every === 0 || i === values.length - 1);
    const lo = Math.min(...kept);
    const span = Math.max(...kept) - lo || 1;
    const y = (v) => (30 - ((v - lo) / span) * 26).toFixed(1);
    const points = kept.map((v, i) => `${((i / Math.max(kept.length - 1, 1)) * 96).toFixed(1)},${y(v)}`).join(' ');
    const box = el('span', `pf-spk ${kept[kept.length - 1] >= kept[0] ? 'is-up' : 'is-down'}`);
    box.innerHTML = `<svg viewBox="0 0 96 34" preserveAspectRatio="none" aria-hidden="true" focusable="false"><line x1="0" x2="96" y1="${y(kept[0])}" y2="${y(kept[0])}" class="pf-spk__base"/><polyline points="${points}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
    return box;
  }

  function buybackLink(entry) {
    const link = el('a', 'pf-link', t.requestBuyback);
    const body = fmt(t.buybackBody, { id: entry.id, title: entry.title });
    link.href = `mailto:${config.buybackEmail}?subject=${encodeURIComponent(t.buybackSubject)}&body=${encodeURIComponent(body)}`;
    return link;
  }

  function footnote(view, data) {
    const node = $('[data-source]', view);
    if (!node || !data.gramPrice) return;
    const when = data.updatedAt ? formatDate(limaDate(data.updatedAt), locale) : '';
    const price = formatMoney(productInCents(parseDec(data.gramPrice), parseDec('1')), locale);
    node.textContent = fmt(t.footnoteSource, { date: when, price });
  }

  // ---- one piece ----
  function renderPiece(data) {
    const view = views.piece;
    const head = $('[data-head]');
    if (head) head.hidden = true;
    const entry = data.entries.find((e) => String(e.id) === String(pieceId)) || (config.preview ? data.entries[0] : null);
    if (!entry) return show('error', t.notFound);
    const gram = data.gramPrice;
    const value = entryValue(entry, gram);
    const cost = BigInt(entry.costBasisCents);
    const date = limaDate(entry.addedAt);

    const photo = $('[data-photo]', view);
    photo.textContent = '';
    const src = entry.image && imageUrl(entry.image, 800);
    if (src) {
      const img = document.createElement('img');
      img.src = src; img.alt = entry.title; img.width = 400; img.height = 400;
      photo.append(img);
    }
    const titleNode = $('[data-piece-title]', view);
    titleNode.textContent = entry.title;
    const number = Number(new URLSearchParams(window.location.search).get('n')) || (config.preview ? pieceNumbers(data.entries).get(String(entry.id)) : null);
    if (number) titleNode.prepend(el('span', 'pf-nb pf-nb--title', String(number)));
    $('[data-piece-meta]', view).textContent = [entry.category, entry.variant].filter(Boolean).join(' · ');
    $('[data-piece-value]', view).textContent = formatMoney(value, locale);
    const change = value - cost;
    $('[data-piece-change]', view).textContent = fmt(t.sinceDate, { change: formatSigned(change, locale), percent: formatPercent(change, cost), date: formatDate(date, locale, false) });
    $('[data-piece-change]', view).classList.toggle('is-negative', change < 0n);

    const rows = [
      [t.rowAdded, fmt(t.rowAddedValue, { date: formatDate(date, locale) })],
      ...(entry.orderName ? [[t.rowOrder, entry.orderName]] : []),
      [t.rowWeight, fmt(t.rowWeightValue, { grams: formatGrams(entry.weightG) })],
      [t.rowPriceThen, `${formatGramPrice(entry.pricePerGramMicros, locale)} / g`],
      [t.rowCost, formatMoney(cost, locale)],
      [t.rowPriceNow, `${formatGramPrice(Math.round(Number(gram) * 1_000_000), locale)} / g`],
      [t.rowValue, formatMoney(value, locale)],
    ];
    const list = $('[data-piece-rows]', view);
    list.textContent = '';
    for (const [label, text] of rows) {
      const row = el('div', 'pf-facts__row');
      row.append(el('dt', '', label), el('dd', '', text));
      list.append(row);
    }
    const buyback = $('[data-buyback]', view);
    const link = buybackLink(entry);
    buyback.href = link.href;

    const history = data.history || [];
    $('[data-cost-legend]', view).textContent = fmt(t.costLegend, { amount: formatMoney(cost, locale) });
    bindRanges(view, (range) => {
      const series = history.length && entry.status === 'active' ? buildSeries({ entries: [entry], history, gramPrice: gram, start: rangeStart(range, today, date), end: today }) : null;
      if (series) {
        // The line starts at what was paid in gold, not at an approximate price for that day.
        series.points[0] = { ...series.points[0], value: Number(cost) / 100 };
      }
      drawChart(view, series, { costLine: Number(cost), numbers: number ? new Map([[String(entry.id), number]]) : null });
    }, entry.status === 'active' ? date : null);
    footnote(view, data);
    show('piece');
  }

  // ---- go ----
  show('loading');
  load().then((data) => {
    if (!data.ok) {
      if (data.reason === 'signed_out') return show('error', t.signedOut);
      return show('error', t.error);
    }
    if (!data.entries.length) return pieceId ? show('error', t.notFound) : show('empty');
    if (!data.gramPrice) return show('error', t.noPrice);
    if (pieceId || (config.preview && new URLSearchParams(window.location.search).has('piece'))) return renderPiece(data);
    return renderDashboard(data);
  }).catch((error) => {
    console.error('portfolio', error);
    show('error', t.error);
  });
}

// The theme editor redraws a section whenever it is edited, and a module script runs only once per page,
// so start again on every section load. Each portfolio element is started once.
function boot(scope) {
  scope.querySelectorAll('[data-portfolio]').forEach((node) => {
    if (node.dataset.pfReady) return;
    node.dataset.pfReady = '1';
    try {
      init(node);
    } catch (error) {
      console.error('portfolio', error);
    }
  });
}

if (typeof document !== 'undefined') {
  boot(document);
  document.addEventListener('shopify:section:load', () => boot(document));
}
