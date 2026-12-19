import { fadeMask } from '../schema';
import { alphaAt } from './blurEdges';
import type { BlurLayer, Gradient, LinearGradient } from '../types';

/**
 * Зоны затухания блюра, % вдоль оси маски (0 = начало оси; при угле 180 —
 * верх блока): start — верхняя граница блюра (конец плато 0, α=0), mid —
 * половинная сила (α=0.5), end — начало плато 1 (α=1). Между ними две рампы:
 * start→mid и mid→end.
 */
export interface FadeZones {
    start: number;
    mid: number;
    end: number;
}

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

function clamp(n: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, n));
}

/** Порядок зон (start ≤ mid ≤ end) и границы 0..100: двигается одна точка — соседние держат порядок. */
export function clampZones(z: FadeZones): FadeZones {
    const end = clamp(z.end, 0, 100);
    const start = clamp(z.start, 0, end);
    const mid = clamp(z.mid, start, end);
    return { start: round1(start), mid: round1(mid), end: round1(end) };
}

/** Зоны с заменённой одной точкой (клавиша FadeZones), в порядке и внутри 0..100. */
export function withZone(z: FadeZones, key: keyof FadeZones, value: number): FadeZones {
    return clampZones({ ...z, [key]: value });
}

export interface MaskZones {
    zones: FadeZones;
    /**
     * маска старого формата затухает «назад» (α падает вдоль своей оси):
     * чтобы записать канонические 4 зоны и сохранить направление визуала,
     * ось разворачивается на 180°
     */
    reversed: boolean;
}

/**
 * Зоны 4-зонного затухания из линейной маски: α сэмплируется вдоль оси
 * (0..100%), start — первый подъём над нулём, mid — первое достижение
 * половины максимума, end — первое достижение максимума. Для радиальной
 * маски и маски из одного стопа — null (стандарт к ним не приводится).
 */
export function fadeZonesFromMask(mask: Gradient | null): MaskZones | null {
    if (mask === null || mask.type !== 'linear' || mask.stops.length < 2) return null;
    const N = 100;
    const a: number[] = [];
    for (let i = 0; i <= N; i++) a.push(alphaAt(mask.stops, i));
    const reversed = a[0] > a[N];
    if (reversed) a.reverse();
    const peak = Math.max(...a);
    if (peak < 0.02) return { zones: { start: 100, mid: 100, end: 100 }, reversed };
    const eps = Math.min(0.02, peak * 0.1);
    const firstAbove = (t: number): number => {
        for (let i = 0; i <= N; i++) {
            if (a[i] >= t) return i;
        }
        return N;
    };
    return {
        zones: { start: firstAbove(eps), mid: firstAbove(peak * 0.5), end: firstAbove(peak - eps) },
        reversed,
    };
}

/** Маска — канонические 4 зоны: 5 чёрных стопов с α 0/0/0.5/1/1 на позициях 0/start/mid/end/100. */
export function isFadeMask(mask: Gradient | null): mask is LinearGradient {
    if (mask === null || mask.type !== 'linear' || mask.repeating) return false;
    const s = [...mask.stops].sort((x, y) => x.pos - y.pos);
    if (s.length !== 5) return false;
    const alphas = [0, 0, 0.5, 1, 1];
    return (
        Math.abs(s[0].pos) < 1e-6 &&
        Math.abs(s[4].pos - 100) < 1e-6 &&
        s.every((stop, i) => Math.abs(stop.alpha - alphas[i]) < 1e-6)
    );
}

/**
 * Записать зоны в маску blur-слоя: канонические 4 зоны (fadeMask); ось —
 * угол текущей маски (у старой «обратной» маски — развёрнутая на 180°,
 * чтобы визуальное направление затухания сохранилось).
 */
/** Записать зоны и угол оси в маску blur-слоя: канонические 4 зоны (fadeMask). */
export function setFade(layer: BlurLayer, zones: FadeZones, angle: number): void {
    layer.mask = fadeMask(angle, zones.start, zones.mid, zones.end);
}

/**
 * Записать зоны в маску blur-слоя; ось — угол текущей маски (у старой
 * «обратной» маски развёрнутый на 180°, чтобы визуальное направление
 * затухания сохранилось).
 */
export function applyFadeZones(layer: BlurLayer, zones: FadeZones): void {
    setFade(layer, zones, fadeAngle(layer));
}

/**
 * Угол оси затухания blur-слоя, приведённый к стандарту «α растёт вдоль
 * оси»: у старой «обратной» маски — развёрнутый на 180° (визуальное
 * направление затухания сохраняется). Нет линейной маски — 180 (сверху вниз).
 */
export function fadeAngle(layer: BlurLayer): number {
    const mask = layer.mask;
    if (mask === null || mask.type !== 'linear') return 180;
    return fadeZonesFromMask(mask)?.reversed === true ? mask.angle + 180 : mask.angle;
}
