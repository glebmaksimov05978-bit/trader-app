// src/services/trainer/patternGenerator.js
//
// Генератор учебных графиков для тренажёра «Тренд»: в процедурно сгенерированный, но реалистично «шумный» ряд цен
// вкладывается настоящая фигура технического анализа, а ответ известен заранее. Чистый модуль без зависимостей:
// одни и те же (тип, семя, шум) всегда дают один и тот же график — поэтому игру, тесты и сравнение с детекторами
// приложения можно воспроизвести.
//
// Принцип (как в ТЗ тренажёра): фигура — это последовательность опорных точек (время, уровень цены). Версия 2
// (2026-11-21, владелец: «слишком примитивные, сделай хаотичнее, но идеальнее, чем на рынке»):
//   • перед фигурой — подводящий тренд (фигуры разворота стоят после движения, как на рынке);
//   • длинные ноги не прямые: внутри 1–3 отката (лесенка), короткие — без них;
//   • между точками — настоящий «броуновский мост» (цена блуждает, но приходит в опорную точку);
//   • волатильность «кучкуется» (спокойные и бурные участки), в треугольниках/флагах затухает, в рывках растёт;
//   • касания границ не идеальны: часть не доходит до линии, тени иногда прокалывают уровень;
//   • свечи с гэпами, тенями разной длины, редкими длинными тенями; объём растёт на рывках;
//   • график «без фигуры» собран тем же способом (случайные развороты), чтобы его нельзя было узнать по текстуре.
// Шум уровня (0.3…0.7) управляет всем сразу: на 1-м уровне фигура читается легко, на 4-м — ближе к живому графику.
// Продолжение графика после фигуры идёт по логике фигуры (разворот/пробой) — но это ТОЛЬКО учебная модель:
// на реальном рынке фигуры не гарантируют продолжения.

// ---------- случайные числа (mulberry32) ----------
export function makeRng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (rng) => Math.sqrt(-2 * Math.log(Math.max(rng(), 1e-9))) * Math.cos(2 * Math.PI * rng());
const lerp = (a, b, k) => a + (b - a) * k;
const rand = (rng, a, b) => a + (b - a) * rng();
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- описание фигур ----------
// Каждая фабрика points(rng, H, nz) возвращает { pts, detectAt, calm?, impulse? }:
//   pts — опорные точки [{t, p, noSub?}] (t — от 0 до 1 по длине фигуры, p — цена в % от стартовой);
//   detectAt — доля длины, когда фигура уже видна целиком (здесь игроку задают вопрос);
//   calm — [t0, t1]: участок, где колебания затухают (треугольники, клинья, флаги);
//   impulse — [t0, t1]: участок рывка (древко флага) — свечи крупнее.
// noSub у точки — ногу, ведущую в неё, не дробить откатами (рывок должен быть рывком).

// Касания двух границ по очереди (треугольник, клин, флаг). upper(f)/lower(f) — границы при f = 0…1 по длине
// участка; lastHigh — каким касанием закончить (перед пробоем вверх — нижним, перед пробоем вниз — верхним).
// Касания не идеальны: часть «недолетает» до линии (тем чаще, чем выше шум); первое — ровно на границе.
function channel(rng, nz, { t0, t1, firstHigh, lastHigh, upper, lower, minN = 6, maxN = 9 }) {
  const ns = [];
  for (let n = minN; n <= maxN; n++) {
    const lastIsHigh = firstHigh ? (n - 1) % 2 === 0 : (n - 1) % 2 === 1;
    if (lastIsHigh === lastHigh) ns.push(n);
  }
  const n = ns[Math.floor(rng() * ns.length)];
  const pts = [];
  for (let i = 0; i < n; i++) {
    const inner = i > 0 && i < n - 1;
    const f = clamp(i / (n - 1) + (inner ? (rng() - 0.5) * 0.45 / (n - 1) : 0), 0, 1);
    const isHigh = firstHigh ? i % 2 === 0 : i % 2 === 1;
    const u = upper(f), l = lower(f), w = Math.abs(u - l);
    let short = 0;
    if (i > 0) short = (rng() < 0.2 + 0.45 * nz ? rand(rng, 0.05, 0.12 + 0.14 * nz) : rand(rng, 0, 0.03)) * w;
    if (i === n - 1) short = Math.min(short, 0.05 * w);
    pts.push({ t: lerp(t0, t1, f), p: isHigh ? u - short : l + short });
  }
  return pts;
}

const mirror = (spec) => (rng, H, nz) => {
  const r = spec(rng, H, nz);
  return { ...r, pts: r.pts.map((q) => ({ ...q, p: -q.p })), leadDir: r.leadDir ? -r.leadDir : undefined };
};

function doubleTop(rng, H) {
  const t1 = rand(rng, 0.24, 0.34);
  const t2 = t1 + rand(rng, 0.2, 0.3);
  const neck = H * rand(rng, 0.3, 0.52);
  const tb = Math.min(0.9, t2 + rand(rng, 0.15, 0.2));
  const below = neck - H * rand(rng, 0.1, 0.22);
  return {
    pts: [
      { t: 0, p: 0 },
      { t: t1, p: H },
      { t: (t1 + t2) / 2 + rand(rng, -0.04, 0.04), p: neck },
      { t: t2, p: H * (1 + rand(rng, -0.035, 0.03)) },
      { t: tb, p: below },
      { t: 1, p: below - H * rand(rng, 0.05, 0.15) },
    ],
    detectAt: t2 + rand(rng, 0.04, 0.07),
  };
}

function headShoulders(rng, H) {
  const ls = H * rand(rng, 0.62, 0.78);
  const n1 = H * rand(rng, 0.24, 0.38);
  const n2 = clamp(n1 + H * rand(rng, -0.08, 0.08), H * 0.18, H * 0.45);
  const rs = clamp(ls * (1 + rand(rng, -0.1, 0.08)), H * 0.55, H * 0.85);
  const tl = rand(rng, 0.15, 0.21), th = rand(rng, 0.46, 0.54), tr = rand(rng, 0.74, 0.8);
  const tb = Math.min(0.94, tr + rand(rng, 0.11, 0.14));
  const below = Math.min(n1, n2) - H * rand(rng, 0.08, 0.18);
  return {
    pts: [
      { t: 0, p: 0 },
      { t: tl, p: ls },
      { t: (tl + th) / 2 + rand(rng, -0.03, 0.03), p: n1 },
      { t: th, p: H },
      { t: (th + tr) / 2 + rand(rng, -0.03, 0.03), p: n2 },
      { t: tr, p: rs },
      { t: tb, p: below },
      { t: 1, p: below - H * rand(rng, 0.03, 0.1) },
    ],
    detectAt: tr + rand(rng, 0.04, 0.06),
  };
}

// Треугольники/клинья: подход к фигуре, касания границ, пробой в сторону логики фигуры.
function converging(rng, H, nz, { upper, lower, up, end }) {
  const t0 = rand(rng, 0.08, 0.13), t1 = rand(rng, 0.84, 0.9);
  return {
    pts: [{ t: 0, p: 0 }, ...channel(rng, nz, { t0, t1, firstHigh: true, lastHigh: !up, upper, lower }), { t: 1, p: end }],
    detectAt: Math.min(0.94, t1 + 0.03),
    calm: [t0, t1],
  };
}

function flagBull(rng, H, nz) {
  const tp = rand(rng, 0.2, 0.28), t1 = rand(rng, 0.84, 0.9);
  const P = H * rand(rng, 1.1, 1.4);         // высота древка
  const slope = H * rand(rng, 0.1, 0.45);    // наклон полотнища против древка (бывает почти горизонтальным)
  const w = H * rand(rng, 0.2, 0.32);        // ширина полотнища
  const upper = (f) => P - slope * f, lower = (f) => P - w - slope * f;
  const flag = channel(rng, nz, { t0: tp, t1, firstHigh: true, lastHigh: false, upper, lower, minN: 6, maxN: 8 });
  flag[0].noSub = true; // древко — один рывок
  return {
    pts: [{ t: 0, p: 0 }, { t: rand(rng, 0.03, 0.06), p: -H * rand(rng, 0.02, 0.08) }, ...flag, { t: 1, p: upper(1) + H * rand(rng, 0.12, 0.25) }],
    detectAt: Math.min(0.94, t1 + 0.03),
    calm: [tp, t1],
    impulse: [0.03, tp],
    leadDir: 1, // подход — по ходу древка (маленькая заминка перед рывком не в счёт)
  };
}

export const PATTERN_SPECS = {
  double_top: { label: 'Двойная вершина', direction: 'down', points: doubleTop },
  double_bottom: { label: 'Двойное дно', direction: 'up', points: mirror(doubleTop) },
  head_shoulders_top: { label: 'Голова и плечи', direction: 'down', points: headShoulders },
  head_shoulders_bottom: { label: 'Перевёрнутые голова и плечи', direction: 'up', points: mirror(headShoulders) },
  triangle_ascending: {
    label: 'Восходящий треугольник', direction: 'up',
    points: (rng, H, nz) => {
      const l0 = rand(rng, 0.05, 0.2);
      return converging(rng, H, nz, { upper: () => H, lower: (f) => H * (l0 + (0.8 - l0) * f), up: true, end: H * rand(rng, 1.12, 1.25) });
    },
  },
  triangle_descending: { label: 'Нисходящий треугольник', direction: 'down', points: null },
  triangle_symmetric: {
    label: 'Симметричный треугольник', direction: 'up',
    points: (rng, H, nz) => {
      const top = rand(rng, 0.4, 0.5), bot = rand(rng, 0.36, 0.46);
      return converging(rng, H, nz, { upper: (f) => H * (1 - top * f), lower: (f) => H * (0.04 + bot * f), up: true, end: H * rand(rng, 0.95, 1.1) });
    },
  },
  wedge_rising: {
    label: 'Восходящий клин', direction: 'down',
    points: (rng, H, nz) => {
      const hiRise = rand(rng, 0.22, 0.34), loRise = rand(rng, 0.78, 0.9);
      return converging(rng, H, nz, { upper: (f) => H * (0.7 + hiRise * f), lower: (f) => H * (0.02 + loRise * f), up: false, end: H * rand(rng, 0.4, 0.55) });
    },
  },
  wedge_falling: { label: 'Нисходящий клин', direction: 'up', points: null },
  flag_bull: { label: 'Флаг (после роста)', direction: 'up', points: flagBull },
  flag_bear: { label: 'Флаг (после падения)', direction: 'down', points: mirror(flagBull) },
};
// Зеркальные пары: нисходящий треугольник — перевёрнутый восходящий, нисходящий клин — перевёрнутый восходящий.
PATTERN_SPECS.triangle_descending.points = mirror(PATTERN_SPECS.triangle_ascending.points);
PATTERN_SPECS.wedge_falling.points = mirror(PATTERN_SPECS.wedge_rising.points);
export const PATTERN_IDS = Object.keys(PATTERN_SPECS);

// ---------- построение ряда ----------
// Длинную ногу a→b (в барах) дробим на 1–3 «ступеньки» с откатами — как растёт или падает живая цена.
// Откаты не выходят за начало ноги и не перекрывают её конец: опорные точки фигуры остаются крайними.
function subdivide(a, b, rng, nz) {
  const L = b.x - a.x;
  const kMax = Math.min(3, Math.floor(L / 7));
  if (b.noSub || kMax < 1) return [];
  const k = Math.min(kMax, Math.floor(rng() * (kMax + 1) * (0.55 + nz)));
  if (k < 1) return [];
  const step = 1 / (k + 1);
  const peaks = [], troughs = [];
  let prevTrough = 0;
  for (let j = 1; j <= k; j++) {
    const peak = Math.min(0.93, j * step + step * rand(rng, -0.1, 0.35));
    const pull = step * rand(rng, 0.35, 0.9) * (0.7 + 0.6 * nz);
    const trough = Math.max(prevTrough + 0.05 * step, 0.06, Math.min(peak - 0.08, peak - pull));
    peaks.push(peak); troughs.push(trough); prevTrough = trough;
  }
  const durs = [];
  let from = 0;
  for (let j = 0; j < k; j++) {
    durs.push((peaks[j] - from) * rand(rng, 0.8, 1.2));
    durs.push((peaks[j] - troughs[j]) * rand(rng, 1.1, 1.9)); // откат медленнее толчка
    from = troughs[j];
  }
  durs.push((1 - from) * rand(rng, 0.8, 1.2));
  const sum = durs.reduce((s, d) => s + d, 0);
  const scaled = durs.map((d) => (d / sum) * L);
  if (scaled.some((d) => d < 1.2)) return [];
  const out = [];
  let x = a.x;
  for (let j = 0; j < k; j++) {
    x += scaled[2 * j]; out.push({ x, p: lerp(a.p, b.p, peaks[j]) });
    x += scaled[2 * j + 1]; out.push({ x, p: lerp(a.p, b.p, troughs[j]) });
  }
  return out;
}

// Волатильность по барам: «кучкуется» (AR(1) в логарифме), затухает на участке calm, растёт на impulse и после фигуры.
function volatility(total, sigma0, nz, rng, { calm, impulse, boost }) {
  const sig = new Array(total);
  let z = 0;
  for (let i = 0; i < total; i++) {
    z = 0.85 * z + gauss(rng) * 0.22 * (0.5 + nz);
    let m = Math.exp(z);
    if (calm && i >= calm[0] && i <= calm[1]) m *= lerp(1, 0.6, (i - calm[0]) / Math.max(1, calm[1] - calm[0]));
    if (impulse && i >= impulse[0] && i <= impulse[1]) m *= 1.35;
    if (boost && i >= boost) m *= 1.2;
    sig[i] = sigma0 * m;
  }
  return sig;
}

// Цена закрытия по опорным точкам: прямая между точками + броуновский мост (блуждание, прибитое к обеим точкам).
function buildCloses(pivots, total, sig, rng) {
  const closes = new Array(total).fill(null);
  for (let s = 0; s < pivots.length - 1; s++) {
    const a = pivots[s], b = pivots[s + 1];
    const lastSeg = s === pivots.length - 2;
    const idx = [];
    for (let i = Math.ceil(a.x - 1e-9); i < total && (i < b.x - 1e-9 || (lastSeg && i <= b.x + 1e-9)); i++) idx.push(i);
    if (!idx.length) continue;
    let w = 0, pos = a.x;
    const ws = [];
    for (const i of idx) {
      w += gauss(rng) * sig[i] * Math.sqrt(Math.max(0, i - pos));
      ws.push(w); pos = i;
    }
    const wEnd = w + gauss(rng) * sig[idx[idx.length - 1]] * Math.sqrt(Math.max(0, b.x - pos));
    idx.forEach((i, j) => {
      const k = b.x === a.x ? 1 : (i - a.x) / (b.x - a.x);
      closes[i] = lerp(a.p, b.p, k) + ws[j] - k * wEnd;
    });
  }
  for (let i = 0; i < total; i++) if (closes[i] == null) closes[i] = i ? closes[i - 1] : pivots[0].p;
  return closes;
}

// Свечи: открытие рядом с прошлым закрытием (маленькие гэпы), тени разной длины, иногда длинные;
// у опорных разворотов фигуры тень нередко прокалывает уровень (закрытие при этом остаётся у уровня).
function toCandles(closes, sig, nz, rng, { probes = [], breakoutAt = null } = {}) {
  const base = 100;
  const day = 86400000;
  const startDate = new Date(Date.UTC(2024, 0, 2));
  const probeAt = new Map(probes.map((q) => [q.i, q.high]));
  const out = [];
  const ranges = [];
  for (let i = 0; i < closes.length; i++) {
    const s = sig[i];
    const c = closes[i];
    const o = i === 0 ? c - gauss(rng) * s * 0.5 : closes[i - 1] + gauss(rng) * s * 0.3;
    let up = Math.abs(gauss(rng)) * s * rand(rng, 0.35, 0.95);
    let dn = Math.abs(gauss(rng)) * s * rand(rng, 0.35, 0.95);
    if (rng() < 0.04 + 0.07 * nz) up *= rand(rng, 2, 3.5);
    if (rng() < 0.04 + 0.07 * nz) dn *= rand(rng, 2, 3.5);
    if (probeAt.has(i) && rng() < 0.55) {
      if (probeAt.get(i)) up += s * rand(rng, 0.5, 1.6); else dn += s * rand(rng, 0.5, 1.6);
    }
    const hi = Math.max(o, c) + up, lo = Math.min(o, c) - dn;
    ranges.push(hi - lo);
    out.push({
      date: new Date(startDate.getTime() + i * day),
      open: base * (1 + o / 100), high: base * (1 + hi / 100), low: base * (1 + lo / 100), close: base * (1 + c / 100),
    });
  }
  const meanRange = ranges.reduce((s, r) => s + r, 0) / ranges.length || 1;
  out.forEach((k, i) => {
    let v = 10000 * Math.exp(gauss(rng) * 0.22) * (0.5 + 0.9 * (ranges[i] / meanRange));
    if (breakoutAt != null && i >= breakoutAt && i < breakoutAt + 3) v *= 1.5;
    k.volume = Math.round(v);
  });
  return out;
}

// Дробит все ноги последовательности опорных точек откатами (кроме помеченных noSub).
function withSubSwings(pivots, rng, nz) {
  const out = [pivots[0]];
  for (let s = 1; s < pivots.length; s++) {
    out.push(...subdivide(pivots[s - 1], pivots[s], rng, nz), pivots[s]);
  }
  return out;
}

// «Без фигуры»: случайные развороты разной длины и размаха с меняющимся наклоном. Подряд идущие вершины
// (и донья) разводятся по высоте, чтобы случайно не нарисовать «двойную вершину».
function randomPivots(total, H, rng) {
  const pts = [{ x: 0, p: 0 }];
  let x = 0, p = 0, dir = rng() < 0.5 ? 1 : -1, drift = gauss(rng) * 0.2;
  while (x < total - 1) {
    if (rng() < 0.25) drift = gauss(rng) * 0.25;
    x = Math.min(total - 1, x + rand(rng, 6, 17));
    p += dir * H * rand(rng, 0.2, 0.75) + drift * H * 0.4;
    if (pts.length >= 2) {
      const twoBack = pts[pts.length - 2].p;
      if (Math.abs(p - twoBack) < 0.08 * H) p += dir * 0.14 * H;
    }
    pts.push({ x, p });
    dir = -dir;
  }
  return pts;
}

/**
 * Один учебный график с фигурой.
 * @param {string} pattern — ключ из PATTERN_SPECS, либо 'none' (случайные развороты без фигуры)
 * @param {{seed?:number, noise?:number, bars?:number, after?:number}} o
 *   noise — «неровность» 0.3…0.7 (как в ТЗ); bars — длина подхода + фигуры; after — сколько свечей продолжения после неё
 * @returns {{candles, cut:number, truth:{pattern, direction, label}, height:number}}
 *   candles — вся последовательность (подход + фигура + продолжение); cut — индекс последней свечи, ВИДИМОЙ игроку
 *   перед вопросом «какая фигура / куда дальше?» (фигура уже видна, продолжение скрыто).
 */
export function generatePattern(pattern, { seed = 1, noise = 0.5, bars = 64, after = 12 } = {}) {
  const rng = makeRng(seed * 2654435761);
  const H = rand(rng, 8, 14); // высота фигуры, % цены
  const nz = clamp(noise, 0, 1);
  const total = bars + after;
  // Типичный ход за свечу, % цены. На живом D1 размах свечи ~1/10 высоты такого окна; здесь мельче — учебный график
  // должен читаться легче рынка, но не выглядеть нарисованным по линейке.
  const sigma0 = H * (0.03 + 0.07 * nz);

  if (pattern === 'none') {
    const pivots = withSubSwings(randomPivots(total, H, rng), rng, nz);
    const sig = volatility(total, sigma0, nz, rng, {});
    const closes = buildCloses(pivots, total, sig, rng);
    return { candles: toCandles(closes, sig, nz, rng), cut: bars - 1, truth: { pattern: 'none', direction: null, label: 'Без фигуры' }, height: H };
  }

  const spec = PATTERN_SPECS[pattern];
  if (!spec) throw new Error(`Неизвестная фигура: ${pattern}`);
  const shape = spec.points(rng, H, nz);

  // Время опорных точек слегка «плывёт» (порядок сохраняется) — фигуры не выходят по линейке.
  const pts = shape.pts.map((q) => ({ ...q }));
  for (let i = 1; i < pts.length - 1; i++) {
    pts[i].t = clamp(pts[i].t + gauss(rng) * 0.008 * (0.5 + nz), pts[i - 1].t + 0.025, pts[i + 1].t - 0.025);
  }

  // Подход: тренд, который приводит к фигуре (продолжает её первую ногу), с одним-двумя откатами.
  const lead = rand(rng, 0.14, 0.22);
  const toBar = (t) => (lead + t * (1 - lead)) * (bars - 1);
  const d0 = shape.leadDir || Math.sign(pts[1].p - pts[0].p) || 1;
  const leadStart = { x: 0, p: pts[0].p - d0 * H * rand(rng, 0.45, 0.85) };
  const figure = pts.map((q) => ({ x: toBar(q.t), p: q.p, noSub: q.noSub, major: true }));
  figure[0].major = false; figure[figure.length - 1].major = false;

  // Продолжение после фигуры (учебная модель): пробой по логике фигуры, иногда с возвратом к уровню.
  const dir = spec.direction === 'up' ? 1 : -1;
  const endX = bars - 1, endP = figure[figure.length - 1].p;
  const M = dir * H * rand(rng, 0.55, 0.95);
  const cont = rng() < 0.35 * (0.5 + nz)
    ? [{ x: endX + after * 0.3, p: endP + 0.45 * M }, { x: endX + after * 0.55, p: endP + 0.2 * M }, { x: total - 1, p: endP + M }]
    : [{ x: total - 1, p: endP + M }];

  const pivots = withSubSwings([leadStart, ...figure, ...cont], rng, nz);
  const sig = volatility(total, sigma0, nz, rng, {
    calm: shape.calm && shape.calm.map(toBar),
    impulse: shape.impulse && shape.impulse.map(toBar),
    boost: endX + 1,
  });
  const closes = buildCloses(pivots, total, sig, rng);

  // Уколы теней у опорных разворотов фигуры: вершина — тень вверх, дно — тень вниз.
  const probes = [];
  for (let i = 1; i < figure.length - 1; i++) {
    if (!figure[i].major) continue;
    const prev = figure[i - 1].p, next = figure[i + 1].p, cur = figure[i].p;
    if (cur > prev && cur > next) probes.push({ i: Math.round(figure[i].x), high: true });
    else if (cur < prev && cur < next) probes.push({ i: Math.round(figure[i].x), high: false });
  }

  const cut = clamp(Math.round(toBar(shape.detectAt)), 1, bars - 2);
  return {
    candles: toCandles(closes, sig, nz, rng, { probes, breakoutAt: endX + 1 }),
    cut,
    truth: { pattern, direction: spec.direction, label: spec.label },
    height: H,
  };
}
