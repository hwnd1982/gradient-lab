/**
 * Юнит-тесты точек затухания блюра (src/lib/blurFade.ts): дефолт «4 зоны» —
 * три точки 0 → 0.5 → 1, и это только дефолт: у каждой точки позиция И
 * прозрачность, точек может быть сколько угодно. Чтение точек из линейной
 * маски (якоря плато — не точки, «обратная» маска — в развёрнутой оси),
 * запись маски по точкам (якоря ставятся сами, id и цвет стопов стабильны
 * для drag на холсте), правка позиции/прозрачности с удержанием порядка,
 * вставка и удаление точек; точки анализа старого формата (fitLayerPoints).
 * Импорт TS — jiti (см. tests/run.mjs).
 */
import { createJiti } from 'jiti';

const ROOT = new URL('..', import.meta.url).pathname;
const jiti = createJiti(import.meta.url);

export let total = 0;
export let failed = 0;
function check(name, cond, extra = '') {
    total += 1;
    if (cond) console.log(`ok   ${name}`);
    else {
        failed += 1;
        console.error(`FAIL ${name} ${extra}`);
    }
}
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const pts = (list) => list.map(([pos, alpha]) => ({ pos, alpha }));
const P = (list) => list.map(([id, pos, alpha], i) => ({ id: id ?? `p${i}`, pos, alpha }));

const { defaultBlurLayer, fitLayerPoints, BlurFitLayerSchema } = await jiti.import(`${ROOT}src/schema.ts`);
const {
    fadeAngle,
    fadeMaskFromPoints,
    fadePointsFromMask,
    insertFadePoint,
    patchFadePoint,
    removeFadePoint,
    setFadePoints,
} = await jiti.import(`${ROOT}src/lib/blurFade.ts`);
const { gradientToCss } = await jiti.import(`${ROOT}src/cssgen.ts`);
const { alphaAt } = await jiti.import(`${ROOT}src/lib/blurEdges.ts`);

// ── 1. дефолт «4 зоны» — три точки 0 → 0.5 → 1 ──
{
    const lower = fadePointsFromMask(defaultBlurLayer(0).mask);
    const upper = fadePointsFromMask(defaultBlurLayer(1).mask);
    check('дефолт нижнего: три точки 40/55/70 с α 0/0.5/1', JSON.stringify(pts(lower.map((p) => [p.pos, p.alpha]))) === JSON.stringify([{ pos: 40, alpha: 0 }, { pos: 55, alpha: 0.5 }, { pos: 70, alpha: 1 }]));
    check('дефолт верхнего: три точки 55/70/85 с α 0/0.5/1', JSON.stringify(pts(upper.map((p) => [p.pos, p.alpha]))) === JSON.stringify([{ pos: 55, alpha: 0 }, { pos: 70, alpha: 0.5 }, { pos: 85, alpha: 1 }]));
    check('радиальная маска — точек нет (null)', fadePointsFromMask({ type: 'radial', cx: 50, cy: 50, shape: 'circle', size: 'farthest-side', rx: 50, ry: 50, repeating: false, stops: [] }) === null);
}

// ── 2. произвольные точки → маска → те же точки ──
{
    const points = P([[undefined, 10, 0.2], [undefined, 60, 0.75]]);
    const mask = fadeMaskFromPoints(90, points);
    check('маска: линейная, ось задана', mask.type === 'linear' && mask.angle === 90 && mask.repeating === false);
    check('якоря плато ставятся сами: (0, α первой) и (100, α последней)', pts(mask.stops.map((s) => [s.pos, s.alpha])).every((p, i, a) => near(p.pos, [0, 10, 60, 100][i]) && near(p.alpha, [0.2, 0.2, 0.75, 0.75][i])) && mask.stops.length === 4);
    check('стопы чёрные — работает альфа', mask.stops.every((s) => s.color === '#000000'));
    check('профиль кусочно-линейный: до 10% α 0.2, на 50% α 0.64, после 60% α 0.75', near(alphaAt(mask.stops, 3), 0.2) && near(alphaAt(mask.stops, 50), 0.64) && near(alphaAt(mask.stops, 80), 0.75));
    check('чтение возвращает те же точки (id сохранены)', JSON.stringify(fadePointsFromMask(mask)) === JSON.stringify(points));
    const edges = fadeMaskFromPoints(180, P([[undefined, 0, 0.2], [undefined, 100, 0.8]]));
    check('крайние точки на краях — якоря не дублируются', edges.stops.length === 2 && near(edges.stops[0].alpha, 0.2) && near(edges.stops[1].alpha, 0.8));
    const five = P([[undefined, 20, 0], [undefined, 30, 0.3], [undefined, 45, 0.3], [undefined, 70, 0.9], [undefined, 85, 0.6]]);
    const mask5 = fadeMaskFromPoints(180, five);
    check('пять точек с любой α — семь стопов', mask5.stops.length === 7 && fadePointsFromMask(mask5).length === 5);
    check('экспорт маски несёт прозрачности точек', /rgba\(0, 0, 0, 0\.3\) 30%/.test(gradientToCss(mask5)) && /rgba\(0, 0, 0, 0\.6\) 100%/.test(gradientToCss(mask5)));
}

// ── 3. «обратная» маска старого формата — точки в развёрнутой оси ──
{
    const stop = (pos, alpha) => ({ id: `s${pos}-${alpha}`, pos, color: '#000000', alpha });
    const reversed = { type: 'linear', angle: 180, repeating: false, stops: [stop(0, 1), stop(100, 0)] };
    check('обратная маска: точки 0 → 1 в развёрнутой оси', pts(fadePointsFromMask(reversed).map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [0, 100][i]) && near(p.alpha, [0, 1][i])));
    check('обратная маска: ось слоя развёрнута на 180°', fadeAngle({ mask: reversed }) === 360);
    check('flip = false — точки в оси самой маски (для холста)', pts(fadePointsFromMask(reversed, false).map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [0, 100][i]) && near(p.alpha, [1, 0][i])));
    const step = { type: 'linear', angle: 180, repeating: false, stops: [stop(50, 1), stop(50, 0)] };
    check('обратная ступень не переворачивается: (50, 0) → (50, 1)', pts(fadePointsFromMask(step).map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, 50) && near(p.alpha, [0, 1][i])));
    check('ступень прямой маски — две точки на одной позиции', fadePointsFromMask({ type: 'linear', angle: 180, repeating: false, stops: [stop(0, 0), stop(50, 0), stop(50, 1), stop(100, 1)] }).length === 2);
}

// ── 4. правка точки: порядок соседей держится, прозрачность 0..1 ──
{
    const base = P([[undefined, 40, 0], [undefined, 55, 0.5], [undefined, 70, 1]]);
    const moved = patchFadePoint(base, 'p0', { pos: 80 });
    check('точка не пересекает соседей: 80 → 55', pts(moved.map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [55, 55, 70][i])) && moved.map((p) => p.id).join() === 'p0,p1,p2');
    check('позиция округляется до 0.1', near(patchFadePoint(base, 'p1', { pos: 55.1234 })[1].pos, 55.1));
    check('позиция вне оси держится в 0..100', near(patchFadePoint(base, 'p2', { pos: 140 })[2].pos, 100) && near(patchFadePoint(base, 'p0', { pos: -5 })[0].pos, 0));
    const opa = patchFadePoint(base, 'p1', { alpha: 1.7 });
    check('прозрачность выше 1 — 1', near(opa[1].alpha, 1) && near(opa[0].alpha, 0) && near(opa[2].alpha, 1));
    check('прозрачность ниже 0 — 0', near(patchFadePoint(base, 'p2', { alpha: -0.2 })[2].alpha, 0));
    check('прозрачность округляется до 0.01', near(patchFadePoint(base, 'p1', { alpha: 0.3333 })[1].alpha, 0.33));
}

// ── 5. вставка и удаление точек ──
{
    const base = P([[undefined, 40, 0], [undefined, 55, 0.5], [undefined, 70, 1]]);
    const four = insertFadePoint(base);
    check('вставка в середину самого длинного отрезка: 47.5% с интерполяцией α 0.25', four.length === 4 && pts(four.map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [40, 47.5, 55, 70][i]) && near(p.alpha, [0, 0.25, 0.5, 1][i])));
    check('вставленная точка — новый id, прежние на месте', four[1].id !== undefined && !base.some((p) => p.id === four[1].id) && four.filter((p) => p.id !== four[1].id).map((p) => p.id).join() === 'p0,p1,p2');
    check('визуал не меняется: α на 47.5% и до вставки 0.25', near(alphaAt(fadeMaskFromPoints(180, base).stops, 47.5), alphaAt(fadeMaskFromPoints(180, four).stops, 47.5)));
    check('одна точка ближе к низу — вторая на верхнем краю с той же α', pts(insertFadePoint(P([['a', 70, 0.6]])).map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [0, 70][i]) && near(p.alpha, 0.6)));
    check('одна точка ближе к верху — вторая на нижнем краю', pts(insertFadePoint(P([['a', 30, 0.6]])).map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [30, 100][i]) && near(p.alpha, 0.6)));
    const two = removeFadePoint(base, 'p1');
    check('удаление средней точки — рампа 40 → 70 напрямую', pts(two.map((p) => [p.pos, p.alpha])).every((p, i) => near(p.pos, [40, 70][i]) && near(p.alpha, [0, 1][i])));
    check('последнюю точку не убирает', removeFadePoint(P([['a', 50, 1]]), 'a').length === 1);
}

// ── 6. запись в слой: id и цвет стопов стабильны (drag на холсте идёт по id) ──
{
    const layer = defaultBlurLayer(0);
    const before = fadePointsFromMask(layer.mask);
    layer.mask.stops.find((s) => s.id === before[2].id).color = '#123456';
    setFadePoints(layer, patchFadePoint(before, before[2].id, { alpha: 0.8 }), 120);
    const after = fadePointsFromMask(layer.mask);
    check('ось слоя сменилась', layer.mask.angle === 120 && fadeAngle(layer) === 120);
    check('id точек пережили запись', after.map((p) => p.id).join() === before.map((p) => p.id).join());
    check('цвет стопа пережил запись', layer.mask.stops.find((s) => s.id === before[2].id).color === '#123456');
    check('новая прозрачность в маске и в якоре плато', near(after[2].alpha, 0.8) && near(alphaAt(layer.mask.stops, 100), 0.8) && near(alphaAt(layer.mask.stops, 90), 0.8));
}

// ── 7. точки анализа: points, а в анализах старого формата — 0 / 0.5 / 1 ──
{
    const legacy = { start: 40, mid: 55, end: 70, linearity: 'linear', skew: 0, radius: 6 };
    check('анализ без points — стандарт «4 зоны»', fitLayerPoints(legacy).every((p, i) => near(p.pos, [40, 55, 70][i]) && near(p.alpha, [0, 0.5, 1][i])));
    const modern = BlurFitLayerSchema.parse({ ...legacy, points: [{ pos: 40, alpha: 0.1 }, { pos: 55, alpha: 0.4 }, { pos: 70, alpha: 0.75 }] });
    check('анализ с points — прозрачность из макета', fitLayerPoints(modern).every((p, i) => near(p.alpha, [0.1, 0.4, 0.75][i])));
    check('схема принимает анализ старого формата (points необязательные)', BlurFitLayerSchema.safeParse(legacy).success);
    check('схема требует хотя бы одну точку', BlurFitLayerSchema.safeParse({ ...legacy, points: [] }).success === false);
}
