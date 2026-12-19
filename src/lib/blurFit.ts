import type { BlockState, BlurFit, BlurFitLayer } from '../types';
import { gradientToCss } from '../cssgen';
import { fadeAngle } from './blurFade';
import { edgeStretch, projectRefCanvas, renderBlock } from './analysis';
import { getCanvas } from './imageCache';

/**
 * Подбор ДВУХ блюров по референсу (analysis.blurFit). Модель стандарта:
 * маска каждого блюра — затухание по оси из трёх точек (дефолт «4 зоны»:
 * плато → рампа → рампа → плато), нижний (::before, малый радиус) затухает
 * выше, верхний (::after, радиус больше) накладывается на вторую половину
 * его затухания. Прозрачность точек — такая, как в макете: 0 → 0.5 → 1
 * лишь дефолт, подгонка возвращает реальные α.
 *
 * Порядок оценки — как ставит задачу методика, сверху вниз:
 *  1. верхняя граница 1-го блюра — НАЧАЛО РАСХОЖДЕНИЯ: первая полоса поперёк
 *     оси, где референс отходит от резкого кадра и отход объясняется блюром
 *     (лучший одиночный фильтр объясняет изменение сильнее шума);
 *  2. радиус 1-го — по чистой полосе сразу под границей (там действует только
 *     он): лучший одиночный гауссиан пулом этих полос;
 *  3. ниже — граница 2-го и его радиус: при известном 1-м перебор радиуса 2-го
 *     совместной регрессией по полосам зоны (::after размывает результат
 *     ::before — стек двух гауссов);
 *  4. затухание: α-профили m1(y), m2(y) → три точки (позиция, прозрачность)
 *     (a, α1) → (b, α2) → (c, α3); прямая рампа или с изломом — по тому,
 *     насколько свободная середина объясняет лучше прямой;
 *  5. уточнение: радиус 1-го пересчитывается ровно по чистой полосе от его
 *     границы до границы 2-го, 2-й — заново при новом 1-м.
 *
 * Полоса (строка рамки поперёк оси): R − S ≈ (1 + g)·(m1·x1 + m2·(x2 + m1·x3)) + c + g·s,
 * где x1 = B1 − S, x2 = B2 − S, x3 = B12 − B1 (::after размывает результат ::before);
 * c и g·s — уровень и «гейн» полосы: затемнение поверх блюра меняет и то и
 * другое и во столько же ослабляет блюр — на (1 + g) α-профили делятся.
 *
 * Ядро (fitProgressiveBlur) чистое: кадры яркости + размытие инъецируются —
 * проверяется на синтетике без канваса. Канвасная склейка — computeBlurFit.
 */

/** Кадр яркости (0..255), w×h, row-major. */
export interface Frame {
    w: number;
    h: number;
    data: Float32Array;
}

/** Вход подбора: кадры в рамке оси (строки = полосы поперёк оси затухания). */
export interface FitInput {
    /** резкий кадр (блок без блюра) с бортом pad — clamp-to-edge для размытия */
    sharp: Frame;
    /** референс, выровненный на блок, без борта */
    ref: Frame;
    /** 1 — пиксель учитывается (внутри блока, вне кромок и скруглённых углов) */
    valid: Uint8Array;
    /** борт sharp, px */
    pad: number;
    /** px рамки на 1 px блока — перевод радиусов в px блока */
    scale: number;
    /** ось анализа, deg (CSS-угол маски: 180 = сверху вниз) */
    angle: number;
}

export interface FitDeps {
    /** кандидаты радиуса, px рамки (по возрастанию) */
    candidates: number[];
    /** размыть кадр (вместе с бортом) на radius px — тот же фильтр, что рендерит браузер */
    blur: (radius: number, frame: Frame) => Frame;
}

/** Кандидаты радиуса, px рамки: чаще у малых (нижний блюр — 5–6 px блока); 20 — дефолт верхнего. */
export const FIT_RADII = [
    0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.75, 4.5, 5.5, 6.5, 8, 10, 12, 14.5, 17.5, 20, 23, 26, 30, 36, 43,
];

/** Длинная сторона рамки подбора, px: радиусы 5–6 px блока остаются различимы. */
const FIT_MAX_SIDE = 360;
/**
 * Порог «полоса видит блюр»: объясненная фильтром доля изменения к остатку
 * (F-отношение ≈ 4σ) — одиночные артефакты и шум его не берут.
 */
const F_DETECT = 16;
/** Полос подряд с замеченным блюром — начало расхождения (граница 1-го блюра). */
const RUN_DETECT = 3;
/** Окно чистой полосы под границей: доля высоты рамки и минимум строк. */
const CLEAN_WINDOW = 0.05;
const CLEAN_MIN_ROWS = 6;
/** Минимальная сила 2-го блюра (α в кадре), чтобы он считался найденным. */
const M_DETECT = 0.2;
/** Радиус 2-го блюра не меньше доли R2_REL радиуса 1-го — иначе стек неотличим от одного блюра. */
const R2_REL = 0.5;
/** |1 + g − 1| не больше — затемнения нет, гейн полосы считается ровно 1. */
const G_FLAT = 0.02;
/** Насколько α 1-го блюра может «упасть» относительно последних полос: по модели он не убывает. */
const MONO_TOL = 0.05;
/** Сколько последних полос держат опору α 1-го блюра (медиана — одиночный шум не мешает). */
const MONO_WINDOW = 5;
/** Шаг сетки α 1-го блюра в совместной регрессии полосы. */
const M1_STEP = 0.02;
/** Запас сетки амплитуды вверх: α = 1 с шумом не срезается (иначе плато занижается), в результат идёт с clamp01. */
const M1_POS = 0.15;
const M1_STEPS = Math.round((1 + M1_POS) / M1_STEP);
/** Запас сетки амплитуды в минус: шум полосы без блюра несмещённый. */
const M1_NEG = 0.1;
const M1_NEG_STEPS = Math.round(M1_NEG / M1_STEP);
/** Минимальная энергия регрессора на пиксель полосы (уровни²): ниже — полоса без текстуры, неинформативна. */
const MIN_ENERGY = 0.05;
/** Формы рампы для грубого перебора: доля рампы до середины. */
const T_STARTS = [0.2, 0.35, 0.5, 0.65, 0.8];
/** Середина не ближе к краям рампы — иначе рампа вырождается в ступень. */
const T_MIN = 0.02;
/** Полос профиля альфы (строки рамки сгоняются в бины). */
const PROFILE_BINS = 200;
/** Окно сглаживания α-профиля, бины в каждую сторону — шум полосы не должен гнуть рампу. */
const SMOOTH_BINS = 2;
/** Связь α середины с хордой (вес к сумме весов профиля): у прямой рампы середина иначе неопределима. */
const PRIOR_MID = 0.004;
/** Середина тяготеет к геометрической середине рампы (вес к сумме весов профиля). */
const PRIOR_CENTER = 0.002;
/** Прямая жёсткая связь (середина на хорде) — модель «рампа без излома». */
const STIFF_MID = 1e4;
/** Прозрачность точек за пределами [−OUT_LEVEL, 1 + OUT_LEVEL] штрафуется (вес к сумме весов). */
const OUT_LEVEL = 0.05;
const OUT_PENALTY = 2;
/** Свободная середина обязана объяснять больше прямой не меньше чем на это (средний квадрат α): прямые дают ≤ 0.0001, изломы ≥ 0.001. */
const LINEAR_GAIN = 0.0004;
/** Наклон первого отрезка к наклону второго: больше EASE_RATIO — быстрый старт, меньше — медленный. */
const EASE_RATIO = 1.38;
/** α ближе к 0 или 1 — округляется в них (шум уровня не выносится в маску). */
const ALPHA_SNAP = 0.02;
/** Подъём α за рампу меньше — затухания нет: α постоянна от границы блюра. */
const MIN_RISE = 0.05;
/**
 * Равные по невязке рампы: ближе граница и уже рампа (на 1% оси) — у профиля
 * без затухания иначе неопределимо. На два порядка меньше реальной разницы
 * невязок: влияет только на точные равенства.
 */
const TIE_START = 1e-6;
const TIE_WIDTH = 1e-6;
/** Отступ valid-маски от края блока, px рамки (кромки и скругления референса). */
const VALID_MARGIN = 2;

const LINEARITY_LABEL: Record<BlurFitLayer['linearity'], string> = {
    linear: 'линейно',
    'ease-in': 'медленный старт',
    'ease-out': 'быстрый старт',
};

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

function clamp01(n: number): number {
    return Math.min(1, Math.max(0, n));
}

/** Медиана чисел (пусто — 0). */
function median(vals: number[]): number {
    if (vals.length === 0) return 0;
    const sorted = [...vals].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/** Абсцисса минимума параболы через три точки; null — точек мало или экстремум не минимум. */
function parabolaMin(xs: number[], ys: number[]): number | null {
    const [x0, x1, x2] = xs;
    const [y0, y1, y2] = ys;
    const div = (x0 - x1) * (x0 - x2) * (x1 - x2);
    if (Math.abs(div) < 1e-12) return null;
    const a = (x2 * (y1 - y0) + x1 * (y0 - y2) + x0 * (y2 - y1)) / div;
    const b = (x2 * x2 * (y0 - y1) + x1 * x1 * (y2 - y0) + x0 * x0 * (y1 - y2)) / div;
    if (!(a > 0)) return null;
    return -b / (2 * a);
}

/**
 * Радиус по остаткам кандидатов: минимум сетки + парабола через логарифмы
 * трёх соседних радиусов (сетка равномерна в логарифмах). Вершина держится
 * между серединами соседних шагов.
 */
function refineRadius(cands: number[], vals: ArrayLike<number>): number {
    const K = cands.length;
    let kBest = 0;
    for (let k = 1; k < K; k++) if (vals[k] < vals[kBest]) kBest = k;
    if (K < 3) return cands[kBest];
    const i0 = kBest === 0 ? 0 : kBest === K - 1 ? K - 3 : kBest - 1;
    const xs = [Math.log(cands[i0]), Math.log(cands[i0 + 1]), Math.log(cands[i0 + 2])];
    const x = parabolaMin(xs, [vals[i0], vals[i0 + 1], vals[i0 + 2]]);
    if (x === null) return cands[kBest];
    const lo = kBest > 0 ? (Math.log(cands[kBest - 1]) + Math.log(cands[kBest])) / 2 : xs[0];
    const hi = kBest < K - 1 ? (Math.log(cands[kBest]) + Math.log(cands[kBest + 1])) / 2 : xs[2];
    return Math.exp(Math.min(hi, Math.max(lo, x)));
}

interface ProfilePoint {
    pos: number;
    m: number;
    w: number;
}

interface RampFit {
    start: number;
    mid: number;
    end: number;
    /** доля рампы до середины (0.5 — середина на геометрической середине); прямой рампе — 0 */
    skew: number;
    /** прозрачность в точках start → mid → end, 0..1 */
    alphas: [number, number, number];
    /** linear — рампа прямая; ease-in — первый отрезок медленнее второго; ease-out — быстрее */
    linearity: BlurFitLayer['linearity'];
}

/** Прозрачность трёх точек рампы: start → mid → end. */
interface Levels {
    u: number;
    v: number;
    w: number;
}

/** Система 3×3 с симметричной матрицей (A — uu, uv, uw, vv, vw, ww) — Гаусс с выбором ведущего. */
function solve3(A: ArrayLike<number>, B: ArrayLike<number>): Levels {
    const m = [
        [A[0], A[1], A[2], B[0]],
        [A[1], A[3], A[4], B[1]],
        [A[2], A[4], A[5], B[2]],
    ];
    for (let col = 0; col < 3; col++) {
        let piv = col;
        for (let r = col + 1; r < 3; r++) {
            if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
        }
        [m[col], m[piv]] = [m[piv], m[col]];
        const d = m[col][col];
        if (Math.abs(d) < 1e-18) continue;
        for (let r = col + 1; r < 3; r++) {
            const f = m[r][col] / d;
            if (f === 0) continue;
            for (let k = col; k < 4; k++) m[r][k] -= f * m[col][k];
        }
    }
    const x = [0, 0, 0];
    for (let r = 2; r >= 0; r--) {
        let s = m[r][3];
        for (let k = r + 1; k < 3; k++) s -= m[r][k] * x[k];
        x[r] = Math.abs(m[r][r]) < 1e-18 ? 0 : s / m[r][r];
    }
    return { u: x[0], v: x[1], w: x[2] };
}

/**
 * Сглаженный α-профиль: взвешенное среднее по окну ±SMOOTH_BINS бинов;
 * веса бинов не меняются (пустой бин веса не набирает).
 */
function smoothProfile(profile: ProfilePoint[]): ProfilePoint[] {
    const n = profile.length;
    const cs = new Float64Array(n + 1);
    const cw = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
        cs[i + 1] = cs[i] + profile[i].w * profile[i].m;
        cw[i + 1] = cw[i] + profile[i].w;
    }
    return profile.map((p, i) => {
        const lo = Math.max(0, i - SMOOTH_BINS);
        const hi = Math.min(n, i + SMOOTH_BINS + 1);
        const w = cw[hi] - cw[lo];
        return { pos: p.pos, m: w > 0 ? (cs[hi] - cs[lo]) / w : p.m, w: p.w };
    });
}

/**
 * Аппроксимация α-профиля рампой через три точки (a, α) → (b, α) → (c, α):
 * a — граница блюра, c — полная сила, b — середина (t — доля рампы до неё);
 * за крайними точками α постоянна. Прозрачность точек — взвешенный МНК при
 * данных позициях (0 → 0.5 → 1 — лишь дефолт). Граница ищется в коридоре
 * [minStart, maxStart]: грубо — формы t × перебор a/c, точно —
 * покоординатный спуск. Пока свободная середина не объясняет заметно больше
 * прямой, рампа считается прямой (середина на хорде). skew = смещение b от
 * геометрической середины в долях длины рампы. null — профиль не выражен.
 */
function fitRamp(profile: ProfilePoint[], minStart: number, maxStart: number): RampFit | null {
    let total = 0;
    let peak = 0;
    for (const p of profile) {
        total += p.w;
        peak = Math.max(peak, p.m);
    }
    if (total <= 0 || peak < M_DETECT) return null;
    // полная сила может лежать за краем рамки (рампа не закончилась) — c ищется до 130
    const pts = smoothProfile(profile).map((p) => ({ pos: p.pos, m: Math.min(1.5, Math.max(-0.5, p.m)), w: p.w }));

    /** Прозрачность точек при данных позициях — взвешенный МНК; midPrior — вес связи α середины с хордой (к сумме весов). */
    const levels = (a: number, b: number, c: number, midPrior: number): Levels => {
        const A = new Float64Array(6);
        const B = new Float64Array(3);
        for (const p of pts) {
            const x = p.pos;
            let su = 0;
            let sv = 0;
            let sw = 0;
            if (x <= a) su = 1;
            else if (x <= b) {
                const f = (x - a) / (b - a);
                su = 1 - f;
                sv = f;
            } else if (x < c) {
                const f = (x - b) / (c - b);
                sv = 1 - f;
                sw = f;
            } else sw = 1;
            const wt = p.w;
            A[0] += wt * su * su;
            A[1] += wt * su * sv;
            A[2] += wt * su * sw;
            A[3] += wt * sv * sv;
            A[4] += wt * sv * sw;
            A[5] += wt * sw * sw;
            B[0] += wt * su * p.m;
            B[1] += wt * sv * p.m;
            B[2] += wt * sw * p.m;
        }
        // строка «α середины = хорда»: v − ((1 − t)·u + t·w) ≈ 0
        const t = (b - a) / (c - a);
        const pw = midPrior * total;
        A[0] += pw * (1 - t) * (1 - t);
        A[1] -= pw * (1 - t);
        A[2] += pw * t * (1 - t);
        A[3] += pw;
        A[4] -= pw * t;
        A[5] += pw * t * t;
        const ridge = 1e-9 * total;
        A[0] += ridge;
        A[3] += ridge;
        A[5] += ridge;
        return solve3(A, B);
    };
    /** Невязка профиля с рампой (a, t, c) при оптимальной прозрачности — средний квадрат α, со штрафами. */
    const cost = (a: number, t: number, c: number, midPrior: number): { e: number; lv: Levels } => {
        const b = a + t * (c - a);
        const lv = levels(a, b, c, midPrior);
        let e = 0;
        for (const p of pts) {
            const x = p.pos;
            let m: number;
            if (x <= a) m = lv.u;
            else if (x <= b) m = lv.u + ((lv.v - lv.u) * (x - a)) / (b - a);
            else if (x < c) m = lv.v + ((lv.w - lv.v) * (x - b)) / (c - b);
            else m = lv.w;
            const d = p.m - m;
            e += p.w * d * d;
        }
        const dMid = lv.v - ((1 - t) * lv.u + t * lv.w);
        e += midPrior * total * dMid * dMid;
        for (const x of [lv.u, lv.v, lv.w]) {
            const out = Math.max(0, -OUT_LEVEL - x, x - 1 - OUT_LEVEL);
            e += OUT_PENALTY * total * out * out;
        }
        e += PRIOR_CENTER * total * (t - 0.5) * (t - 0.5);
        e += TIE_START * total * (a - minStart) + TIE_WIDTH * total * (c - a);
        return { e: e / total, lv };
    };
    interface Shape {
        a: number;
        t: number;
        c: number;
        e: number;
    }
    /** Поиск рампы при границе не выше cap: грубо — формы t × перебор a/c, точно — покоординатный спуск с дроблением шага. */
    const search = (cap: number): Shape => {
        const hi = Math.max(minStart, Math.min(cap, 99));
        let found: Shape = { a: minStart, t: 0.5, c: 100, e: Infinity };
        const tryFit = (a: number, t: number, c: number): void => {
            if (!(c > a) || t < T_MIN || t > 1 - T_MIN) return;
            const e = cost(a, t, c, PRIOR_MID).e;
            if (e < found.e) found = { a, t, c, e };
        };
        for (const t of T_STARTS) {
            for (let a = minStart; a <= hi; a += 1) {
                for (let c = a + 1; c <= 130; c += 1) tryFit(a, t, c);
            }
        }
        for (let step = 1; step >= 0.05; step /= 2) {
            for (let pass = 0; pass < 60; pass++) {
                const { a, t, c } = found;
                tryFit(Math.max(minStart, a - step), t, c);
                tryFit(Math.min(hi, a + step), t, c);
                tryFit(a, t - step, c);
                tryFit(a, t + step, c);
                tryFit(a, t, c - step);
                tryFit(a, t, c + step);
                if (found.a === a && found.t === t && found.c === c) break;
            }
        }
        return found;
    };
    let best = search(maxStart);
    // граница упёрлась в коридор — блюр есть уже выше начала расхождения
    // (плато с α > 0): рампа начинается ниже, коридор открывается
    if (best.a >= Math.max(minStart, Math.min(maxStart, 99)) - 1e-9 && maxStart < 99) {
        const open = search(99);
        if (open.e < best.e) best = open;
    }
    // затухания нет: α до рампы и после одна — постоянная прозрачность от границы
    const flatLv = levels(best.a, best.a + 0.5 * (best.c - best.a), best.c, STIFF_MID);
    if (Math.abs(flatLv.w - flatLv.u) < MIN_RISE) {
        const s = clampRange(best.a);
        return { start: s, mid: s, end: s, skew: 0, alphas: [flatLv.w, flatLv.w, flatLv.w], linearity: 'linear' };
    }
    // рампа короче 1% — ступень: α до и после
    if (best.c - best.a < 1) {
        const s = (best.a + best.c) / 2;
        const stepLv = levels(s - 0.25, s, s + 0.25, STIFF_MID);
        return { start: s, mid: s, end: s, skew: 0, alphas: [stepLv.u, (stepLv.u + stepLv.w) / 2, stepLv.w], linearity: 'linear' };
    }
    // прямая рампа: середина на хорде
    const straight = cost(best.a, 0.5, best.c, STIFF_MID);
    const free = cost(best.a, best.t, best.c, PRIOR_MID);
    if (straight.e - free.e < LINEAR_GAIN) {
        return { start: best.a, mid: (best.a + best.c) / 2, end: best.c, skew: 0, alphas: [straight.lv.u, straight.lv.v, straight.lv.w], linearity: 'linear' };
    }
    const b = best.a + best.t * (best.c - best.a);
    const { u, v, w } = free.lv;
    const s1 = Math.abs((v - u) / (b - best.a));
    const s2 = Math.abs((w - v) / (best.c - b));
    const linearity: RampFit['linearity'] =
        s1 + s2 < 1e-6 || (s1 <= EASE_RATIO * s2 && s2 <= EASE_RATIO * s1)
            ? 'linear'
            : s1 > s2
              ? 'ease-out'
              : 'ease-in';
    if (linearity === 'linear') {
        return { start: best.a, mid: (best.a + best.c) / 2, end: best.c, skew: 0, alphas: [straight.lv.u, straight.lv.v, straight.lv.w], linearity };
    }
    return { start: best.a, mid: b, end: best.c, skew: best.t - 0.5, alphas: [u, v, w], linearity };
}

/** Профиль в рамке: [start, mid, end] в 0..100. */
const clampRange = (v: number): number => Math.min(100, Math.max(0, v));

/** Совместная регрессия по всем полосам при данных радиусах. */
interface Joint {
    /** радиус 2-го блюра, px рамки; null — второго нет */
    r2: number | null;
    /** остаток полосы после модели */
    rss: Float64Array;
    /** α 1-го блюра по полосам */
    m1: Float32Array;
    /** α 2-го блюра по полосам */
    m2: Float32Array;
    /** вес полосы в профиле 1-го / 2-го: энергия его регрессора после удаления гейна */
    w1: Float64Array;
    w2: Float64Array;
}

/**
 * Ядро подбора: по кадрам резкого блока и референса в рамке оси находит
 * границы, линейность затухания и радиусы двух блюров. null — блюра в
 * референсе нет (расхождение с резким кадром не объясняется фильтром).
 */
export function fitProgressiveBlur(input: FitInput, deps: FitDeps): BlurFit | null {
    const { sharp, ref, valid, pad, scale } = input;
    const W = ref.w;
    const H = ref.h;
    const Wp = sharp.w;
    const cands = [...deps.candidates].sort((a, b) => a - b);
    const K = cands.length;
    if (W < 8 || H < 8 || K < 2) return null;
    const minRowPx = Math.max(24, Math.round(0.12 * W));

    // резкий кадр без борта
    const S = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) S[y * W + x] = sharp.data[(y + pad) * Wp + x + pad];
    }

    // ── 0. полосы: суммы по валидным пикселям ──
    // d = R − S; s = S — регрессор «гейна»: затемнение полосы меняет и уровень c, и наклон g·s
    const rowOk = new Uint8Array(H);
    const n = new Float64Array(H);
    const Y = new Float64Array(H);
    const YY = new Float64Array(H);
    const Ss = new Float64Array(H);
    const SS = new Float64Array(H);
    const SY = new Float64Array(H);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = y * W + x;
            if (valid[i] === 0) continue;
            const s = S[i];
            const d = ref.data[i] - s;
            n[y] += 1;
            Y[y] += d;
            YY[y] += d * d;
            Ss[y] += s;
            SS[y] += s * s;
            SY[y] += s * d;
        }
    }
    // центрированные суммы: энергия s (Sss), ковариация s·d (Ssy); R0 — остаток полосы после (c + g·s)
    const Sss = new Float64Array(H);
    const Ssy = new Float64Array(H);
    const R0 = new Float64Array(H);
    for (let y = 0; y < H; y++) {
        if (n[y] < minRowPx) continue;
        rowOk[y] = 1;
        const syy = Math.max(0, YY[y] - (Y[y] * Y[y]) / n[y]);
        Sss[y] = Math.max(0, SS[y] - (Ss[y] * Ss[y]) / n[y]);
        Ssy[y] = SY[y] - (Ss[y] * Y[y]) / n[y];
        R0[y] = Sss[y] > 1e-9 ? Math.max(0, syy - (Ssy[y] * Ssy[y]) / Sss[y]) : syy;
    }

    const blurSharpCache = new Map<number, Frame>();
    const blurSharp = (r: number): Frame => {
        let f = blurSharpCache.get(r);
        if (f === undefined) {
            f = deps.blur(r, sharp);
            blurSharpCache.set(r, f);
        }
        return f;
    };
    // стек: 2-й блюр по кадру 1-го (::after размывает результат ::before)
    const stackCache = new Map<string, Frame>();
    const stack = (r1: number, r2: number): Frame => {
        const key = `${r1}:${r2}`;
        let f = stackCache.get(key);
        if (f === undefined) {
            f = deps.blur(r2, blurSharp(r1));
            stackCache.set(key, f);
        }
        return f;
    };

    // ── одиночные кандидаты: остаток полосы после «c + g·s + m·(B_r − S)» ──
    const rssK = new Float64Array(K * H);
    for (let k = 0; k < K; k++) {
        const B = blurSharp(cands[k]).data;
        // по строкам: Σx, Σx², Σx·d, Σx·s
        const col = new Float64Array(H * 4);
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (valid[i] === 0) continue;
                const s = S[i];
                const xv = B[(y + pad) * Wp + x + pad] - s;
                const b = y * 4;
                col[b] += xv;
                col[b + 1] += xv * xv;
                col[b + 2] += xv * (ref.data[i] - s);
                col[b + 3] += xv * s;
            }
        }
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            const b = y * 4;
            const sxx = Math.max(0, col[b + 1] - (col[b] * col[b]) / n[y]);
            const sxy = col[b + 2] - (col[b] * Y[y]) / n[y];
            const sxs = col[b + 3] - (col[b] * Ss[y]) / n[y];
            // регрессор после удаления гейна: «рабочая» энергия и ковариация с d
            let uxx = sxx;
            let uxy = sxy;
            if (Sss[y] > 1e-9) {
                uxx = Math.max(0, sxx - (sxs * sxs) / Sss[y]);
                uxy = sxy - (sxs * Ssy[y]) / Sss[y];
            }
            rssK[k * H + y] = uxx > MIN_ENERGY * n[y] ? Math.max(0, R0[y] - (uxy * uxy) / uxx) : R0[y];
        }
    }

    // ── 1. верхняя граница 1-го блюра — начало расхождения ──
    // полоса видит блюр, когда лучший одиночный фильтр объясняет изменение
    // сильнее шума (F-отношение); граница — первая из полос подряд
    const changed = new Uint8Array(H);
    for (let y = 0; y < H; y++) {
        if (rowOk[y] === 0) continue;
        let explained = 0;
        for (let k = 0; k < K; k++) explained = Math.max(explained, R0[y] - rssK[k * H + y]);
        const rest = Math.max(R0[y] - explained, 1e-9);
        if (explained > 0 && (explained * (n[y] - 4)) / rest > F_DETECT) changed[y] = 1;
    }
    let top = -1;
    for (let y = 0; y + RUN_DETECT <= H; y++) {
        let run = true;
        for (let j = 0; j < RUN_DETECT; j++) {
            if (changed[y + j] === 0) {
                run = false;
                break;
            }
        }
        if (run) {
            top = y;
            break;
        }
    }
    if (top < 0) return null;

    // лучший одиночный радиус пулом полос [y0, y1): минимум суммарного остатка
    const radiusInRange = (y0: number, y1: number): number | null => {
        const total = new Float64Array(K);
        let rows = 0;
        for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
            if (rowOk[y] === 0) continue;
            rows++;
            for (let k = 0; k < K; k++) total[k] += rssK[k * H + y];
        }
        return rows >= RUN_DETECT ? refineRadius(cands, total) : null;
    };

    // совместная регрессия полос: R − S ≈ m1·x1 + m2·z + c + g·s, z = x2 + m1·x3;
    // при фиксированном m1 неизвестные (m2, g, c) решаются в замкнутой форме
    const joint = (r1: number, r2: number | null): Joint => {
        const B1 = blurSharp(r1).data;
        const B2 = r2 === null ? null : blurSharp(r2).data;
        const B12 = r2 === null || B2 === null ? null : stack(r1, r2).data;
        const out: Joint = {
            r2,
            rss: new Float64Array(H),
            m1: new Float32Array(H),
            m2: new Float32Array(H),
            w1: new Float64Array(H),
            w2: new Float64Array(H),
        };
        // по строкам — попарные суммы x1, u = x2, v = x3 с d и s:
        // Σx1 Σu Σv · Σx1² Σu² Σv² · Σx1u Σx1v Σuv · Σx1d Σud Σvd · Σx1s Σus Σvs
        const acc = new Float64Array(H * 15);
        // гейн предыдущей полосы и α 1-го блюра последних полос — опора текущей (сверху вниз)
        let qPrior = 1;
        const recent: number[] = [];
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (valid[i] === 0) continue;
                const pi = (y + pad) * Wp + x + pad;
                const s = S[i];
                const d = ref.data[i] - s;
                const x1 = B1[pi] - s;
                const b = y * 15;
                acc[b] += x1;
                acc[b + 3] += x1 * x1;
                acc[b + 9] += x1 * d;
                acc[b + 12] += x1 * s;
                if (B2 === null || B12 === null) continue;
                const u = B2[pi] - s;
                const v = B12[pi] - B1[pi];
                acc[b + 1] += u;
                acc[b + 2] += v;
                acc[b + 4] += u * u;
                acc[b + 5] += v * v;
                acc[b + 6] += x1 * u;
                acc[b + 7] += x1 * v;
                acc[b + 8] += u * v;
                acc[b + 10] += u * d;
                acc[b + 11] += v * d;
                acc[b + 13] += u * s;
                acc[b + 14] += v * s;
            }
        }
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            const b = y * 15;
            const nn = n[y];
            const hasS = Sss[y] > 1e-9;
            // суммы → центрированные → после удаления гейна (проекция из s):
            // tE — энергия вектора, tD — ковариация с d, tX — двух векторов
            const cS = (sum: number, ss: number): number => (hasS ? ss - (sum * Ss[y]) / nn : 0);
            const tE = (sum: number, sq: number, ss: number): number => {
                const cxx = Math.max(0, sq - (sum * sum) / nn);
                return hasS ? Math.max(0, cxx - (cS(sum, ss) * cS(sum, ss)) / Sss[y]) : cxx;
            };
            const tD = (sum: number, sd: number, ss: number): number => {
                const cxy = sd - (sum * Y[y]) / nn;
                return hasS ? cxy - (cS(sum, ss) * Ssy[y]) / Sss[y] : cxy;
            };
            const tX = (sa: number, sb: number, sab: number, ssa: number, ssb: number): number => {
                const cab = sab - (sa * sb) / nn;
                return hasS ? cab - (cS(sa, ssa) * cS(sb, ssb)) / Sss[y] : cab;
            };
            const u11 = tE(acc[b], acc[b + 3], acc[b + 12]);
            const u1y = tD(acc[b], acc[b + 9], acc[b + 12]);
            out.w1[y] = u11 / nn;
            // затемнение поверх блюра (или иная экспозиция кадров) ослабляет и сам
            // блюр: регрессия видит m̂ = (1 + g)·m, где g — наклон остатка на s;
            // α маски = m̂ / (1 + g), внутри z стоит истинный α 1-го (inner)
            const gainOf = (a: number, m2: number, inner: number): number => {
                if (!hasS) return 1;
                let es = Ssy[y] - a * (acc[b + 12] - (acc[b] * Ss[y]) / nn);
                if (inner > 0) {
                    const cUS = acc[b + 13] - (acc[b + 1] * Ss[y]) / nn;
                    const cVS = acc[b + 14] - (acc[b + 2] * Ss[y]) / nn;
                    es -= m2 * (cUS + inner * cVS);
                }
                return Math.max(0.2, 1 + es / Sss[y]);
            };
            const mAlone = u11 > 1e-9 ? u1y / u11 : 0;
            // без текстуры полоса неинформативна: энергия регрессора — круглый шум,
            // деление на неё даёт мусорные α (потом — в опору следующих полос)
            if (u11 < MIN_ENERGY * nn) {
                out.w1[y] = 0;
                out.rss[y] = R0[y];
                continue;
            }
            if (B12 === null) {
                out.m1[y] = mAlone / gainOf(mAlone, 0, 0);
                out.rss[y] = Math.max(0, R0[y] - (u1y * u1y) / u11);
                continue;
            }            const uuu = tE(acc[b + 1], acc[b + 4], acc[b + 13]);
            const vv = tE(acc[b + 2], acc[b + 5], acc[b + 14]);
            const udy = tD(acc[b + 1], acc[b + 10], acc[b + 13]);
            const vdy = tD(acc[b + 2], acc[b + 11], acc[b + 14]);
            const uv = tX(acc[b + 1], acc[b + 2], acc[b + 8], acc[b + 13], acc[b + 14]);
            const u1 = tX(acc[b], acc[b + 1], acc[b + 6], acc[b + 12], acc[b + 13]);
            const v1 = tX(acc[b], acc[b + 2], acc[b + 7], acc[b + 12], acc[b + 14]);
            interface RowFit {
                e: number;
                a: number;
                m2: number;
                inner: number;
                zz: number;
            }
            // перебор амплитуды a 1-го блюра при известном гейне q, a ≥ aMin;
            // сетка уходит в минус — шум вокруг нуля несмещённый
            const solve = (q: number, aMin: number): RowFit => {
                let best: RowFit = { e: Infinity, a: 0, m2: 0, inner: 0, zz: 0 };
                for (let i = -M1_NEG_STEPS; i <= M1_STEPS; i++) {
                    const a = i * M1_STEP;
                    if (a < aMin - 1e-9) continue;
                    const inner = Math.min(1, a / q);
                    // невязка d − a·x1 против z = u + inner·v
                    const zz = uuu + 2 * inner * uv + inner * inner * vv;
                    const zy = udy + inner * vdy - a * (u1 + inner * v1);
                    const base = R0[y] - 2 * a * u1y + a * a * u11;
                    const hasZ = zz > MIN_ENERGY * nn;
                    const e = hasZ ? base - (zy * zy) / zz : base;
                    if (e < best.e) best = { e, a, m2: hasZ ? zy / zz : 0, inner, zz: Math.max(0, zz) };
                }
                return best;
            };
            // где работают оба блюра, x1 ≈ x2 − x3 (большой блюр почти стирает
            // детали малого): «1-й + 2-й + лёгкое затемнение» объясняет полосу
            // не хуже «только 2-й + сильное затемнение». Развязывают структуру
            // модели: α 1-го вдоль оси не убывает (затухание сверху вниз), гейн
            // меняется плавно —
            // полоса опирается на предыдущие (aMin — пол амплитуды по медиане
            // последних полос, одиночный шум не «рахватывает» его вверх; q — гейн)
            const flat = Math.abs(qPrior - 1) < G_FLAT;
            const q = flat ? 1 : qPrior;
            const aMin = Math.max(-M1_NEG, q * (median(recent) - MONO_TOL));
            const first = solve(q, aMin);
            const q2 = flat ? 1 : gainOf(first.a, first.m2, first.inner);
            const second = q2 === q ? first : solve(q2, aMin);
            const g = gainOf(second.a, second.m2, second.inner);
            qPrior = g;
            out.m1[y] = second.a / g;
            out.m2[y] = second.m2 / g;
            out.rss[y] = Math.max(0, second.e);
            out.w2[y] = second.zz / nn;
            recent.push(out.m1[y]);
            if (recent.length > MONO_WINDOW) recent.shift();
        }
        return out;
    };

    const rowAt = (pos: number): number => Math.round((pos / 100) * (H - 1));
    const posAt = (y: number): number => (y / Math.max(1, H - 1)) * 100;

    // суммарный остаток по полосам зоны — от границы вниз
    const pooled = (j: Joint, y0: number): number => {
        let s = 0;
        for (let y = Math.max(0, y0); y < H; y++) if (rowOk[y] !== 0) s += j.rss[y];
        return s;
    };

    // ── 3. 2-й блюр при известном 1-м: перебор радиуса; полоса «нуждается» во 2-м,
    // когда совместная модель объясняет её значимо лучше одиночной — первая из
    // таких полос подряд кончает чистую полосу 1-го ──
    const scanSecond = (r1: number): { est: Joint; y2: number } => {
        const alone = joint(r1, null);
        const alts = cands.slice(1).map((r2) => joint(r1, r2));
        const need = new Uint8Array(H);
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            let minRss = alone.rss[y];
            for (const j of alts) minRss = Math.min(minRss, j.rss[y]);
            const explained = alone.rss[y] - minRss;
            if (explained > 0 && (explained * (n[y] - 5)) / Math.max(minRss, 1e-9) > F_DETECT) need[y] = 1;
        }
        let y2 = -1;
        for (let y = top + RUN_DETECT; y + RUN_DETECT <= H && y2 < 0; y++) {
            let run = true;
            for (let j = 0; j < RUN_DETECT; j++) {
                if (need[y + j] === 0) {
                    run = false;
                    break;
                }
            }
            if (run) y2 = y;
        }
        // радиус 2-го выбирают полосы, где он работает: выше y2 кандидаты различаются одним шумом
        const from = y2 >= 0 ? y2 : top;
        const vals = alts.map((j) => pooled(j, from));
        let kb = 0;
        for (let i = 1; i < vals.length; i++) if (vals[i] < vals[kb]) kb = i;
        // ни один кандидат не объяснил больше, чем один 1-й блюр, — второго нет
        const r2 =
            y2 >= 0 && vals.length > 0 && vals[kb] < pooled(alone, from) ? refineRadius(cands.slice(1), vals) : null;
        // второй не отличим от первого (стек ≈ 1-й блюр) — одного блюра достаточно
        if (r2 === null || r2 < R2_REL * r1) return { est: alone, y2: -1 };
        return { est: joint(r1, r2), y2 };
    };

    const nb = Math.min(PROFILE_BINS, H);
    // профиль в бинах оси: взвешенное среднее α (вес — энергия регрессора полосы)
    const binProfile = (m: ArrayLike<number>, w: ArrayLike<number>): { pos: number; m: number; w: number }[] => {
        const sum = new Float64Array(nb * 2);
        for (let y = 0; y < H; y++) {
            if (rowOk[y] === 0) continue;
            const b = Math.min(nb - 1, Math.floor((y / H) * nb));
            sum[b * 2] += w[y] * Math.min(1.5, Math.max(-0.5, m[y]));
            sum[b * 2 + 1] += w[y];
        }
        return Array.from({ length: nb }, (_, b) => ({
            pos: ((b + 0.5) / nb) * 100,
            m: sum[b * 2 + 1] > 0 ? sum[b * 2] / sum[b * 2 + 1] : 0,
            w: sum[b * 2 + 1],
        }));
    };

    // ── 4. α-профили → границы a/b/c и линейность каждого блюра ──
    const ramps = (j: Joint): { first: RampFit; second: RampFit | null } | null => {
        const topPos = posAt(top);
        // 1-й блюр: граница — начало расхождения (первая полоса, где референс
        // отходит от резкого кадра); рампа дорисовывает её до α = 0
        const first = fitRamp(binProfile(j.m1, j.w1), Math.max(0, topPos - 15), Math.min(100, topPos + 25));
        if (first === null) return null;
        let second: RampFit | null = null;
        if (j.r2 !== null) {
            let peak = 0;
            for (let y = 0; y < H; y++) if (rowOk[y] !== 0) peak = Math.max(peak, j.m2[y]);
            if (peak >= M_DETECT) second = fitRamp(binProfile(j.m2, j.w2), first.start, 100);
        }
        if (second !== null && second.start < first.start) {
            // граница 2-го ищется НИЖЕ границы 1-го
            second.start = first.start;
            second.mid =
                second.linearity === 'linear'
                    ? (second.start + second.end) / 2
                    : Math.max(second.mid, second.start);
        }
        return { first, second };
    };

    // ── 2–3. радиус 1-го — по чистой полосе от границы вниз; её конец — там,
    // где начинается 2-й; уточнённый радиус снова ищет конец, до сходимости ──
    const winRows = Math.max(CLEAN_MIN_ROWS, Math.round(CLEAN_WINDOW * H));
    let r1 = radiusInRange(top, top + winRows);
    if (r1 === null) return null;
    let scan = scanSecond(r1);
    for (let pass = 0; pass < 4 && scan.y2 >= 0; pass++) {
        const exact = radiusInRange(top, scan.y2);
        if (exact === null || Math.abs(Math.log(exact / r1)) <= 0.02) break;
        r1 = exact;
        scan = scanSecond(r1);
    }
    let est = scan.est;
    if (est.r2 === null) {
        // один блюр: радиус — по всей зоне
        const whole = radiusInRange(top, H);
        if (whole !== null) r1 = whole;
        est = joint(r1, null);
    }
    let fit = ramps(est);
    if (fit === null) return null;
    // ── 5. уточнение: 1-й блюр — ровно по чистой полосе до границы 2-го ──
    if (fit.second !== null) {
        const exact = radiusInRange(rowAt(fit.first.start), rowAt(fit.second.start));
        if (exact !== null && Math.abs(Math.log(exact / r1)) > 0.02) {
            r1 = exact;
            est = scanSecond(r1).est;
            const again = ramps(est);
            if (again === null) return null;
            fit = again;
        }
    }

    /** Прозрачность точки в результат: 0..1, два знака; у 0 и 1 — без шума уровня. */
    const alphaOut = (x: number): number => {
        const a = clamp01(x);
        return Math.abs(a) < ALPHA_SNAP ? 0 : Math.abs(1 - a) < ALPHA_SNAP ? 1 : round2(a);
    };
    const toLayer = (r: RampFit, radius: number): BlurFitLayer => {
        const start = round1(clampRange(r.start));
        const mid = round1(clampRange(r.mid));
        const end = round1(clampRange(r.end));
        const alphas = r.alphas.map(alphaOut);
        return {
            start,
            mid,
            end,
            points: [
                { pos: start, alpha: alphas[0] },
                { pos: mid, alpha: alphas[1] },
                { pos: end, alpha: alphas[2] },
            ],
            linearity: r.linearity,
            skew: r.linearity === 'linear' ? 0 : round2(r.skew),
            radius: Math.round(Math.max(0, radius / scale) * 2) / 2,
        };
    };
    const layers: BlurFitLayer[] =
        fit.second === null ? [toLayer(fit.first, r1)] : [toLayer(fit.first, r1), toLayer(fit.second, est.r2 ?? 0)];
    const ratio =
        layers.length === 2 && layers[0].radius > 0
            ? round2(layers[1].radius / layers[0].radius)
            : null;

    // точность: необъяснённая доля изменения в зоне (выше шума); шум — пул
    // полос над границей, где блюра нет
    let noiseN = 0;
    let noiseRSS = 0;
    for (let y = 0; y < top; y++) {
        if (rowOk[y] === 0) continue;
        noiseN += n[y];
        noiseRSS += R0[y];
    }
    const noiseVar = noiseN > 0 ? noiseRSS / noiseN : 0;
    let num = 0;
    let den = 0;
    let zoneRows = 0;
    let zoneOk = 0;
    for (let y = top; y < H; y++) {
        if (rowOk[y] === 0) continue;
        num += est.rss[y] - noiseVar * n[y];
        den += R0[y] - noiseVar * n[y];
        zoneRows++;
        zoneOk += changed[y];
    }
    const unexplained = den > 1e-9 ? Math.min(1, Math.max(0, num / den)) : 1;
    const confidence = round2(
        clamp01((1 - unexplained) * (0.6 + (0.4 * zoneOk) / Math.max(1, zoneRows)))
    );

    const parts = layers.map((l, i) => {
        const pts = l.points ?? [];
        const at = (k: number): string => `${pts[k]?.pos ?? 0}% (α ${pts[k]?.alpha ?? 0})`;
        return `${i + 1}-й блюр: граница ${at(0)} · середина ${at(1)} · полный ${at(2)} · ${LINEARITY_LABEL[l.linearity]} · радиус ${l.radius}px`;
    });
    return {
        angle: round1(input.angle),
        layers,
        radiusRatio: ratio,
        confidence,
        verdict: `${parts.join('; ')}; ${
            ratio !== null ? `радиусы различаются в ${ratio}×` : 'второй блюр не найден'
        }; точность ${Math.round(confidence * 100)}%`,
    };
}

// ── канвасная склейка: блок без блюра + референс → рамка оси ──

function fingerprint(s: string): string {
    return `${s.length}:${s.slice(0, 48)}:${s.slice(-48)}`;
}

/**
 * Ключ подбора: поля, от которых он зависит (геометрия, резкий кадр,
 * референс и его трансформ, ось). Правки радиусов и стопов маски в ключ не
 * входят — подбор не пересчитывается, пока не сменится референс или кадр.
 */
export function blurFitKey(state: BlockState): string {
    return JSON.stringify([
        state.w,
        state.h,
        state.radius,
        round1(fitAxisAngle(state)),
        state.base.kind,
        state.base.kind === 'image' ? fingerprint(state.base.image ?? '') : '',
        state.base.fit,
        state.base.posX,
        state.base.posY,
        gradientToCss(state.base.gradient),
        state.mask.enabled,
        fingerprint(state.compare.refImage ?? ''),
        state.compare.x,
        state.compare.y,
        state.compare.scale,
    ]);
}

/** Ось анализа — угол маски слоя 0 (180 = сверху вниз); нет слоя — 180. */
export function fitAxisAngle(state: BlockState): number {
    const first = state.blur.layers[0];
    return first === undefined ? 180 : fadeAngle(first);
}

/** Яркость кадра: весь канвас (pad = 0) или внутренность, борт pad по краям срезается. */
function lumaFrame(canvas: HTMLCanvasElement, pad = 0): Frame | null {
    const w = canvas.width - pad * 2;
    const h = canvas.height - pad * 2;
    if (w <= 0 || h <= 0) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const d = ctx.getImageData(pad, pad, w, h).data;
    const data = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
        data[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
    }
    return { w, h, data };
}

/** Кадр в рамке оси: контент поворачивается так, что ось маски идёт сверху вниз (строки = полосы поперёк оси). */
function rotateFrame(
    src: HTMLCanvasElement,
    angle: number,
    fw: number,
    fh: number,
    pad: number
): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas');
    canvas.width = fw + pad * 2;
    canvas.height = fh + pad * 2;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(((180 - angle) * Math.PI) / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return canvas;
}

/** valid-маска: непрозрачные пиксели маски блока, эрозия на margin px (кромки и скругления не считаются). */
function erodeMask(canvas: HTMLCanvasElement, pad: number, margin: number): Uint8Array | null {
    const w = canvas.width - pad * 2;
    const h = canvas.height - pad * 2;
    if (w <= 0 || h <= 0) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const d = ctx.getImageData(pad, pad, w, h).data;
    const inside = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) inside[i] = d[i * 4 + 3] >= 250 ? 1 : 0;
    // box-sum окном (2m+1)²: пиксель валиден, если весь квадрат внутри блока
    const win = margin * 2 + 1;
    const full = win * win;
    const row = new Int32Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        let run = 0;
        for (let x = -margin; x < w + margin; x++) {
            if (x + margin < w && x + margin >= 0) run += inside[y * w + x + margin];
            if (x - margin - 1 >= 0) run -= inside[y * w + x - margin - 1];
            if (x >= 0) row[y * w + x] = run;
        }
    }
    for (let x = 0; x < w; x++) {
        let run = 0;
        for (let y = -margin; y < h + margin; y++) {
            if (y + margin < h && y + margin >= 0) run += row[(y + margin) * w + x];
            if (y - margin - 1 >= 0) run -= row[(y - margin - 1) * w + x];
            if (y >= 0) out[y * w + x] = run >= full ? 1 : 0;
        }
    }
    return out;
}

/**
 * Подобрать два блюра: резкий кадр (блок без блюра) против референса в рамке
 * оси маски. null — нет картинки блока (нечего размывать), референс не
 * выровнен или блюр в нём не найден.
 */
export async function computeBlurFit(
    state: BlockState,
    refCanvas: HTMLCanvasElement
): Promise<BlurFit | null> {
    if (state.base.kind !== 'image' || state.base.image === null) return null;
    const baseImg = await getCanvas(state.base.image);
    const angle = fitAxisAngle(state);
    const s = Math.min(1, FIT_MAX_SIDE / Math.max(state.w, state.h));
    const W = Math.max(1, Math.round(state.w * s));
    const H = Math.max(1, Math.round(state.h * s));
    const sharpCanvas = renderBlock(state, baseImg, { scale: s, skipBlur: true });
    const refAligned = projectRefCanvas(state, refCanvas, W, H, s);
    if (!refAligned) return null;

    // рамка оси: повернутый блок вписан в fw×fh; 0..100% оси = вся высота рамки
    const a = ((180 - angle) * Math.PI) / 180;
    const fw = Math.max(1, Math.round(Math.abs(W * Math.cos(a)) + Math.abs(H * Math.sin(a))));
    const fh = Math.max(1, Math.round(Math.abs(W * Math.sin(a)) + Math.abs(H * Math.cos(a))));
    const rMax = FIT_RADII[FIT_RADII.length - 1];
    // борт clamp-to-edge под размытие: CSS blur(R) — гауссиан с σ ≈ R (замер по
    // канвасу Chromium: σ ≈ 1.05–1.1·R); support ≈ 3σ. 1.5·R_max покрывает его
    // целиком для R ≤ 21 px, у крупных кандидатов хвост попадает только на
    // концы рамки — яркость читается без альфы, цвет там остаётся корректным
    const pad = Math.ceil(rMax * 1.5) + 3;
    const sharpPad = edgeStretch(sharpCanvas, pad) ?? sharpCanvas;
    const refPad = edgeStretch(refAligned, pad) ?? refAligned;
    // маска блока (клип border-radius) без растяжения — эрозия valid по ней
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = W;
    maskCanvas.height = H;
    const maskCtx = maskCanvas.getContext('2d');
    if (!maskCtx) return null;
    maskCtx.fillStyle = '#fff';
    maskCtx.fillRect(0, 0, W, H);
    maskCtx.globalCompositeOperation = 'destination-in';
    maskCtx.drawImage(sharpCanvas, 0, 0);

    const sharpFrameFull = rotateFrame(sharpPad, angle, fw, fh, pad);
    const refFrameFull = rotateFrame(refPad, angle, fw, fh, pad);
    const maskFrame = rotateFrame(maskCanvas, angle, fw, fh, pad);
    if (!sharpFrameFull || !refFrameFull || !maskFrame) return null;
    // кадры с бортом: sharp целиком (clamp-to-edge для размытия), ref — внутренность
    const sharpFrame = lumaFrame(sharpFrameFull);
    const refFrame = lumaFrame(refFrameFull, pad);
    const valid = erodeMask(maskFrame, pad, VALID_MARGIN);
    if (!sharpFrame || !refFrame || !valid) return null;
    if (sharpFrame.w !== refFrame.w + pad * 2 || sharpFrame.h !== refFrame.h + pad * 2) return null;

    // размытие канвасом — тот же фильтр blur(), что рендерит браузер; кадры sharp-семейства держат свои канвасы
    const canvasOf = new WeakMap<Frame, HTMLCanvasElement>();
    canvasOf.set(sharpFrame, sharpFrameFull);
    const blur = (radius: number, frame: Frame): Frame => {
        const src = canvasOf.get(frame);
        if (!src) return frame;
        const dst = document.createElement('canvas');
        dst.width = src.width;
        dst.height = src.height;
        const ctx = dst.getContext('2d', { willReadFrequently: true });
        if (!ctx) return frame;
        ctx.filter = `blur(${radius}px)`;
        ctx.drawImage(src, 0, 0);
        const out = lumaFrame(dst);
        if (out) canvasOf.set(out, dst);
        return out ?? frame;
    };
    return fitProgressiveBlur(
        { sharp: sharpFrame, ref: refFrame, valid, pad, scale: s, angle },
        { candidates: FIT_RADII, blur }
    );
}
