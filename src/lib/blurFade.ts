import { fadeMask, uid } from '../schema';
import { alphaAt } from './blurEdges';
import type { BlurLayer, Gradient, LinearGradient, Stop } from '../types';

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

function clamp01(n: number): number {
    return Math.min(1, Math.max(0, n));
}

/**
 * Точки затухания блюра, % вдоль оси маски (0 = начало оси; при угле 180 —
 * верх блока): кусочно-линейный профиль прозрачности α; за крайними точками
 * α постоянна. Дефолт — стандарт «4 зоны»: три точки 0 → 0.5 → 1
 * (defaultFadePoints); дальше число точек и их прозрачность свободные —
 * точки добавляются, убираются, у каждой правятся позиция и α.
 */
export interface FadePoint {
    /** id стопа маски — стабилен между правками (drag точки на холсте) */
    id: string;
    /** % вдоль оси, 0..100; порядок точек держится */
    pos: number;
    /** прозрачность 0..1 */
    alpha: number;
}

/**
 * Маска старого формата затухает «назад» (α падает вдоль своей оси):
 * точки такой маски читаются в развёрнутой на 180° оси.
 */
function isReversed(mask: LinearGradient): boolean {
    return alphaAt(mask.stops, 0) > alphaAt(mask.stops, 100);
}

/**
 * Точки затухания линейной маски. Якоря плато точками не считаются: крайний
 * стоп с той же α, что сосед, лишь закрепляет постоянную зону за крайними
 * точками (маска по точкам ставит его сама). flip = false — точки в оси
 * самой маски (холст двигает стопы по нарисованной оси), иначе «обратная»
 * маска читается в развёрнутой на 180° оси. null — маска радиальная.
 */
export function fadePointsFromMask(mask: Gradient | null, flip = true): FadePoint[] | null {
    if (mask === null || mask.type !== 'linear') return null;
    const sorted = [...mask.stops].sort((a, c) => a.pos - c.pos);
    if (sorted.length === 0) return null;
    let pts: FadePoint[];
    if (flip && isReversed(mask)) {
        // в развёрнутой оси стопы одной позиции идут в обратном порядке — ступень не переворачивается
        const order = new Map(sorted.map((s, i) => [s.id, i]));
        pts = sorted
            .map((s) => ({ id: s.id, pos: 100 - s.pos, alpha: s.alpha }))
            .sort((a, c) => a.pos - c.pos || (order.get(c.id) ?? 0) - (order.get(a.id) ?? 0));
    } else {
        pts = sorted.map((s) => ({ id: s.id, pos: s.pos, alpha: s.alpha }));
    }
    const second = pts[1];
    if (second !== undefined && second.pos > pts[0].pos && Math.abs(second.alpha - pts[0].alpha) < 1e-6) {
        pts.shift();
    }
    const last = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    if (last !== undefined && prev !== undefined && last.pos > prev.pos && Math.abs(last.alpha - prev.alpha) < 1e-6) {
        pts.pop();
    }
    return pts;
}

/**
 * Маска по точкам затухания: чёрные стопы (0, α первой точки) → точки →
 * (100, α последней точки); якоря ставятся, пока крайняя точка не на краю.
 * id и цвет стопов предыдущей маски сохраняются (drag на холсте идёт по id).
 */
export function fadeMaskFromPoints(angle: number, points: FadePoint[], prev: Gradient | null = null): LinearGradient {
    const old = new Map(prev !== null && prev.type === 'linear' ? prev.stops.map((s) => [s.id, s] as const) : []);
    const black = (pos: number, alpha: number): Stop => ({ id: uid(), pos, color: '#000000', alpha });
    const stops: Stop[] = [];
    const first = points[0];
    const last = points[points.length - 1];
    if (first === undefined || last === undefined) {
        return { ...fadeMask(angle, 40, 55, 70) };
    }
    if (first.pos > 0) stops.push(black(0, first.alpha));
    for (const p of points) {
        const keep = old.get(p.id);
        stops.push(keep === undefined ? { id: p.id, pos: p.pos, color: '#000000', alpha: p.alpha } : { ...keep, pos: p.pos, alpha: p.alpha });
    }
    if (last.pos < 100) stops.push(black(100, last.alpha));
    return { type: 'linear', angle, repeating: false, stops };
}

/** Записать точки в маску blur-слоя; ось — заданная, без аргумента — текущая ось слоя. */
export function setFadePoints(layer: BlurLayer, points: FadePoint[], angle?: number): void {
    layer.mask = fadeMaskFromPoints(angle ?? fadeAngle(layer), points, layer.mask);
}

/**
 * Точки с заменённой позицией/прозрачностью одной из них: двигаемая точка
 * не пересекает соседей (позиция — 0.1, внутри 0..100), прозрачность — 0..1
 * с двумя знаками.
 */
export function patchFadePoint(points: FadePoint[], id: string, patch: { pos?: number; alpha?: number }): FadePoint[] {
    const at = points.findIndex((p) => p.id === id);
    if (at < 0) return points;
    const lo = points[at - 1]?.pos ?? 0;
    const hi = points[at + 1]?.pos ?? 100;
    return points.map((p, i) => {
        if (i !== at) return p;
        const next = { ...p };
        if (patch.pos !== undefined) next.pos = round1(Math.min(hi, Math.max(lo, Number.isFinite(patch.pos) ? patch.pos : lo)));
        if (patch.alpha !== undefined) next.alpha = round2(clamp01(Number.isFinite(patch.alpha) ? patch.alpha : 0));
        return next;
    });
}

/**
 * Вставить точку в середину самого длинного отрезка: α интерполируется,
 * визуал не меняется. Единственная точка получает вторую на свободном краю
 * с той же α.
 */
export function insertFadePoint(points: FadePoint[]): FadePoint[] {
    if (points.length < 2) {
        const p = points[0] ?? { id: uid(), pos: 0, alpha: 1 };
        const edge: FadePoint = { id: uid(), pos: p.pos >= 50 ? 0 : 100, alpha: p.alpha };
        return p.pos >= 50 ? [edge, p] : [p, edge];
    }
    let at = 1;
    let widest = -1;
    for (let i = 1; i < points.length; i++) {
        const w = points[i].pos - points[i - 1].pos;
        if (w > widest) {
            widest = w;
            at = i;
        }
    }
    const a = points[at - 1];
    const b = points[at];
    const inserted: FadePoint = {
        id: uid(),
        pos: round1((a.pos + b.pos) / 2),
        alpha: round2((a.alpha + b.alpha) / 2),
    };
    return [...points.slice(0, at), inserted, ...points.slice(at)];
}

/** Точки без одной; последнюю не убирает (маска без точек не определена). */
export function removeFadePoint(points: FadePoint[], id: string): FadePoint[] {
    return points.length <= 1 ? points : points.filter((p) => p.id !== id);
}

/**
 * Угол оси затухания blur-слоя, приведённый к стандарту «α растёт вдоль
 * оси»: у старой «обратной» маски — развёрнутый на 180° (визуальное
 * направление затухания сохраняется). Нет линейной маски — 180 (сверху вниз).
 */
export function fadeAngle(layer: BlurLayer): number {
    const mask = layer.mask;
    if (mask === null || mask.type !== 'linear') return 180;
    return isReversed(mask) ? mask.angle + 180 : mask.angle;
}
