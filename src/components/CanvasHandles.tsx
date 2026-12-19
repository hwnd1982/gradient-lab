import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { blurRectBox, linearDir, pxToBoxPct, radialCenter } from '../lib/axis';
import { startPointerDrag } from '../lib/drag';
import { fadePointsFromMask } from '../lib/blurFade';
import { fmtNum } from '../lib/color';
import { readGradient, targetAxisRect } from '../targets';
import { fitLayerPoints } from '../schema';
import { useLabStore } from '../store';

interface CanvasHandlesProps {
    stageRef: RefObject<HTMLDivElement | null>;
}

function round01(n: number): number {
    return Math.round(n * 10) / 10;
}

/** Вынос оси за длину градиента: хэндл поворота не совпадает с крайними стопами. */
const AXIS_EXT = 28;
/** id клипа границ зон по скруглению блока (CanvasHandles один на холст). */
const CLIP_ID = 'gl-canvas-handles-clip';
/** Shift+drag точки затухания поперёк оси на столько px стейджа — прозрачность 0 → 1. */
const ALPHA_DRAG_PX = 160;

/** Углы равны с точностью до полуградуса (mod 360). */
function sameAngle(a: number, b: number): boolean {
    const d = Math.abs((((a - b) % 360) + 360) % 360);
    return d < 0.5 || d > 359.5;
}

/**
 * Канвас-хэндлы активного таргета поверх стейджа. linear — ось через центр
 * (drag по линии и за хэндл на конце — поворот), стопы градиента ромбами на
 * оси (drag вдоль оси — позиция стопа, порядок соседей держится); для маски
 * blur-слоя — точки затухания (якоря плато стоят на месте) ещё и пунктирными
 * границами зон поперёк блока, в подписи позиция и прозрачность, Shift+drag
 * поперёк оси — прозрачность точки: инструмент распределения блюра на
 * холсте. radial (легаси) — крестовина центра, для ellipse+explicit — ромбы
 * радиусов rx/ry. Линии уровней (пунктирные границы зон blur-маски и
 * янтарные направляющие подбора «макет N% · α …») выключаются кнопкой
 * «Уровни» над стейджем — при ручном подборе они мешают.
 * Хэндлы: белый fill, синяя обводка; Alt/Space делают их прозрачными для
 * указателя (приоритет блока и пана).
 */
export function CanvasHandles({ stageRef }: CanvasHandlesProps) {
    const state = useLabStore((s) => s.state);
    const activeTarget = useLabStore((s) => s.activeTarget);
    const gradient = useLabStore((s) => s.getGradient(s.activeTarget));
    const fit = useLabStore((s) => s.blurFit?.fit ?? null);
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const viewSpace = useLabStore((s) => s.viewSpace);
    // линии уровней (пунктирные границы зон + янтарные направляющие) можно
    // выключить — при ручном подборе они мешают; ось и точки остаются
    const showLevels = useLabStore((s) => s.showLevels);
    const pushed = useRef(false);
    // Alt удерживается: хэндлы становятся «прозрачными» для указателя —
    // события уходят блоку под ними (drag/углы блока)
    const [altDown, setAltDown] = useState(false);
    useEffect(() => {
        const down = (e: KeyboardEvent) => {
            if (e.key !== 'Alt') return;
            e.preventDefault(); // не активируем меню браузера
            setAltDown(true);
        };
        const up = (e: KeyboardEvent) => {
            if (e.key === 'Alt') setAltDown(false);
        };
        const reset = () => setAltDown(false);
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        window.addEventListener('blur', reset);
        return () => {
            window.removeEventListener('keydown', down);
            window.removeEventListener('keyup', up);
            window.removeEventListener('blur', reset);
        };
    }, []);
    // класс интерактивных групп: с Alt — выключены (приоритет блока),
    // с Space — тоже (пан вью глушит канвасные драги)
    const pe = altDown || viewSpace ? 'pointer-events-none' : 'pointer-events-auto';

    const active =
        gradient !== null &&
        ((activeTarget.kind === 'base' && state.base.kind === 'gradient') ||
            activeTarget.kind === 'layer' ||
            (activeTarget.kind === 'mask' && state.mask.enabled) ||
            (activeTarget.kind === 'blurMask' &&
                state.blur.enabled &&
                state.blur.layers[activeTarget.layer] !== undefined &&
                state.blur.layers[activeTarget.layer].mask !== null) ||
            (activeTarget.kind === 'blurBg' &&
                state.blur.enabled &&
                state.blur.layers[activeTarget.layer] !== undefined &&
                state.blur.layers[activeTarget.layer].gradient !== null) ||
            (activeTarget.kind === 'underlay' &&
                state.blur.underlay.enabled &&
                state.blur.underlay.gradient !== null) ||
            (activeTarget.kind === 'clipText' && state.clipText.enabled) ||
            (activeTarget.kind === 'animFrom' && state.anim.enabled) ||
            (activeTarget.kind === 'animTo' && state.anim.enabled));

    // первый шаг жеста — единственный push в past, дальше transient-обновления
    const beginGesture = () => {
        if (!pushed.current) {
            pushHistory();
            pushed.current = true;
        }
    };

    // экранные -> канвасные координаты: снимаем пан и зум wrapper-а стейджа
    // (все координатные жесты обязаны видеть систему блока при любом зуме)
    const stagePoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect) return null;
        const { viewPan, viewZoom } = useLabStore.getState();
        const k = viewZoom / 100;
        return {
            x: (clientX - rect.left - viewPan.x) / k,
            y: (clientY - rect.top - viewPan.y) / k,
        };
    };

    if (!active || !gradient) return null;

    const b = { x: state.x, y: state.y, w: state.w, h: state.h };
    // система координат оси активного градиента: rect-таргеты (слой с частичным
    // rect) — свой rect (градиент считается от border-box элемента), прочие — блок
    const axisRect = targetAxisRect(state, activeTarget);
    const axisBox = axisRect !== undefined ? blurRectBox(axisRect, b) : b;
    const centerX = axisBox.x + axisBox.w / 2;
    const centerY = axisBox.y + axisBox.h / 2;

    // linear: угол A -> вектор оси (sin A, -cos A) (CSS: 0 = to top, 90 = to right)
    const onRotatePointerDown = (e: ReactPointerEvent) => {
        if (e.button !== 0 || viewSpace) return;
        e.stopPropagation();
        pushed.current = false;
        startPointerDrag(e, ({ x, y }) => {
            const p = stagePoint(x, y);
            if (!p) return;
            const vx = p.x - centerX;
            const vy = p.y - centerY;
            if (Math.hypot(vx, vy) < 12) return; // у центра угол неустойчив
            const deg = (Math.atan2(vx, -vy) * 180) / Math.PI;
            const norm = ((deg % 360) + 360) % 360;
            beginGesture();
            update(
                (d) => {
                    const g = readGradient(d, activeTarget);
                    if (g?.type === 'linear') g.angle = round01(norm);
                },
                { transient: true }
            );
        });
    };

    const onCenterPointerDown = (e: ReactPointerEvent) => {
        if (e.button !== 0 || viewSpace) return;
        e.stopPropagation();
        pushed.current = false;
        startPointerDrag(e, ({ x, y }) => {
            const p = stagePoint(x, y);
            if (!p) return;
            const pct = pxToBoxPct(p.x, p.y, axisBox);
            const cx = round01(pct.x);
            const cy = round01(pct.y);
            beginGesture();
            update(
                (d) => {
                    const g = readGradient(d, activeTarget);
                    if (g?.type === 'radial') {
                        g.cx = cx;
                        g.cy = cy;
                    }
                },
                { transient: true }
            );
        });
    };

    const onRadiusPointerDown = (e: ReactPointerEvent, axis: 'rx' | 'ry') => {
        if (e.button !== 0 || viewSpace) return;
        e.stopPropagation();
        if (!gradient || gradient.type !== 'radial') return;
        pushed.current = false;
        const gcx = gradient.cx;
        const gcy = gradient.cy;
        startPointerDrag(e, ({ x, y }) => {
            const p = stagePoint(x, y);
            if (!p) return;
            beginGesture();
            update(
                (d) => {
                    const g = readGradient(d, activeTarget);
                    if (g?.type !== 'radial') return;
                    const pct = pxToBoxPct(p.x, p.y, axisBox);
                    if (axis === 'rx') {
                        g.rx = Math.max(0, round01(pct.x - gcx));
                    } else {
                        g.ry = Math.max(0, round01(pct.y - gcy));
                    }
                },
                { transient: true }
            );
        });
    };

    let handles = null;
    if (gradient.type === 'linear') {
        const dir = linearDir(gradient.angle);
        // длина линии градиента CSS: проекция диагонали области на ось
        const len = Math.abs(axisBox.w * dir.x) + Math.abs(axisBox.h * dir.y);
        if (len > 0) {
            const ext = len / 2 + AXIS_EXT;
            const p1 = { x: centerX - dir.x * ext, y: centerY - dir.y * ext };
            const p2 = { x: centerX + dir.x * ext, y: centerY + dir.y * ext };
            const sorted = [...gradient.stops].sort((a, c) => a.pos - c.pos);
            // точки затухания маски blur-слоя (в оси самой маски): якоря плато не двигаются
            const fade = activeTarget.kind === 'blurMask' ? fadePointsFromMask(gradient, false) : null;
            const dragStops = fade ?? sorted;
            const at = (pos: number) => ({
                x: centerX + dir.x * ((pos / 100 - 0.5) * len),
                y: centerY + dir.y * ((pos / 100 - 0.5) * len),
            });

            // границы зон — поперёк оси, через весь блок (клип по скруглению)
            const n = { x: -dir.y, y: dir.x };
            const span = Math.hypot(b.w, b.h) + 2;
            const radius = Math.min(state.radius, b.w / 2, b.h / 2);
            // сторона подписи: вправо от оси, у горизонтальной оси — вниз
            const side =
                Math.abs(n.x) >= Math.abs(n.y)
                    ? { x: n.x >= 0 ? 1 : -1, y: 0 }
                    : { x: 0, y: 1 };
            const labelPos = (q: { x: number; y: number }, off: number) => ({
                x: q.x + side.x * off,
                y: q.y + side.y * off,
                anchor: side.x < 0 ? ('end' as const) : side.x > 0 ? ('start' as const) : ('middle' as const),
            });

            const stopDrag = (e: ReactPointerEvent, stopId: string) => {
                if (e.button !== 0 || viewSpace) return;
                e.stopPropagation();
                const idx = sorted.findIndex((s) => s.id === stopId);
                if (idx < 0) return;
                // Shift на точке затухания меняет не позицию, а прозрачность — тянуть поперёк оси
                const alphaMode = e.shiftKey && fade?.some((p) => p.id === stopId) === true;
                const startAlpha = sorted[idx].alpha;
                // соседние стопы держат порядок: двигаемый не пересекает их
                const lo = idx > 0 ? sorted[idx - 1].pos : 0;
                const hi = idx < sorted.length - 1 ? sorted[idx + 1].pos : 100;
                pushed.current = false;
                startPointerDrag(e, ({ x, y }) => {
                    const p = stagePoint(x, y);
                    if (!p) return;
                    // проекция указателя на ось -> % вдоль оси (0 = начало, 100 = конец)
                    const t =
                        (((p.x - centerX) * dir.x + (p.y - centerY) * dir.y) / len) * 100 + 50;
                    const pos = round01(Math.min(hi, Math.max(lo, t)));
                    // проекция поперёк оси (в сторону подписи — плюс), px стейджа
                    const perp = (p.x - centerX) * side.x + (p.y - centerY) * side.y;
                    const alpha =
                        Math.round(Math.min(1, Math.max(0, startAlpha + perp / ALPHA_DRAG_PX)) * 100) / 100;
                    beginGesture();
                    update(
                        (d) => {
                            const g = readGradient(d, activeTarget);
                            const stop = g?.stops.find((s) => s.id === stopId);
                            if (!stop) return;
                            if (alphaMode) stop.alpha = alpha;
                            else stop.pos = pos;
                        },
                        { transient: true }
                    );
                });
            };
            const zoneLines =
                showLevels && activeTarget.kind === 'blurMask' ? (
                    <g clipPath={`url(#${CLIP_ID})`}>
                        {dragStops.map((stop) => {
                            const q = at(stop.pos);
                            return (
                                <g
                                    key={stop.id}
                                    className={`${pe} cursor-move touch-none`}
                                    onPointerDown={(e) => stopDrag(e, stop.id)}
                                >
                                    <line
                                        x1={q.x - n.x * span}
                                        y1={q.y - n.y * span}
                                        x2={q.x + n.x * span}
                                        y2={q.y + n.y * span}
                                        stroke="transparent"
                                        strokeWidth={10}
                                    />
                                    <line
                                        x1={q.x - n.x * span}
                                        y1={q.y - n.y * span}
                                        x2={q.x + n.x * span}
                                        y2={q.y + n.y * span}
                                        stroke="rgba(255, 255, 255, 0.6)"
                                        strokeWidth={1}
                                        strokeDasharray="4 4"
                                    />
                                </g>
                            );
                        })}
                    </g>
                ) : null;

            // предполагаемые границы активного слоя по макету (analysis.blurFit) —
            // только когда ось слоя совпадает с осью анализа
            const fitAngle = fit?.angle ?? null;
            const fitLayer =
                fit !== null && activeTarget.kind === 'blurMask'
                    ? (fit.layers[activeTarget.layer] ?? null)
                    : null;
            const fitGuides =
                showLevels &&
                fitLayer !== null &&
                fitAngle !== null &&
                sameAngle(gradient.angle, fitAngle) ? (
                    <g clipPath={`url(#${CLIP_ID})`} className="pointer-events-none">
                        {fitLayerPoints(fitLayer).map((pt, i) => {
                            const q = at(pt.pos);
                            // подпись макета — с противоположной стороны оси, чтобы не липнуть к подписям точек
                            const fq = labelPos(q, -14);
                            const fitAnchor = side.x < 0 ? 'start' : side.x > 0 ? 'end' : 'middle';
                            return (
                                <g key={i}>
                                    <line
                                        x1={q.x - n.x * span}
                                        y1={q.y - n.y * span}
                                        x2={q.x + n.x * span}
                                        y2={q.y + n.y * span}
                                        stroke="#f59e0b"
                                        strokeWidth={1}
                                        strokeDasharray="2 4"
                                    />
                                    <text
                                        x={fq.x}
                                        y={fq.y}
                                        textAnchor={fitAnchor}
                                        dominantBaseline="central"
                                        fontSize={10}
                                        paintOrder="stroke"
                                        stroke="rgba(0, 0, 0, 0.6)"
                                        strokeWidth={3}
                                        fill="#f59e0b"
                                    >
                                        {`макет ${fmtNum(pt.pos)}% · α ${fmtNum(pt.alpha, 2)}`}
                                    </text>
                                </g>
                            );
                        })}
                    </g>
                ) : null;

            handles = (
                <>
                    <defs>
                        <clipPath id={CLIP_ID}>
                            <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={radius} />
                        </clipPath>
                    </defs>
                    {fitGuides}
                    {zoneLines}
                    <line
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke="rgba(255, 255, 255, 0.55)"
                        strokeWidth={1}
                        strokeDasharray="5 4"
                    />
                    {/* сама линия — тоже поворот: тянешь в любом месте */}
                    <g className={`${pe} cursor-grab touch-none`} onPointerDown={onRotatePointerDown}>
                        <line
                            x1={p1.x}
                            y1={p1.y}
                            x2={p2.x}
                            y2={p2.y}
                            stroke="transparent"
                            strokeWidth={14}
                        />
                        <circle cx={p2.x} cy={p2.y} r={14} fill="transparent" />
                        <circle
                            cx={p2.x}
                            cy={p2.y}
                            r={5.5}
                            fill="#fff"
                            stroke="#3b82f6"
                            strokeWidth={2}
                        />
                    </g>
                    <circle cx={centerX} cy={centerY} r={2.5} fill="rgba(255, 255, 255, 0.55)" />
                    {/* точки затухания: ромбы на оси, в подписи позиция и прозрачность */}
                    {dragStops.map((stop) => {
                        const q = at(stop.pos);
                        const lp = labelPos(q, 14);
                        return (
                            <g
                                key={stop.id}
                                className={`${pe} cursor-move touch-none`}
                                onPointerDown={(e) => stopDrag(e, stop.id)}
                            >
                                <rect
                                    x={q.x - 9}
                                    y={q.y - 9}
                                    width={18}
                                    height={18}
                                    fill="transparent"
                                />
                                <rect
                                    x={q.x - 4.5}
                                    y={q.y - 4.5}
                                    width={9}
                                    height={9}
                                    fill="#fff"
                                    stroke="#3b82f6"
                                    strokeWidth={2}
                                    transform={`rotate(45 ${q.x} ${q.y})`}
                                />
                                <text
                                    x={lp.x}
                                    y={lp.y}
                                    textAnchor={lp.anchor}
                                    dominantBaseline="central"
                                    fontSize={10}
                                    paintOrder="stroke"
                                    stroke="rgba(0, 0, 0, 0.6)"
                                    strokeWidth={3}
                                    fill="#fff"
                                >
                                    {fade
                                        ? `${fmtNum(stop.pos)}% · α ${fmtNum(stop.alpha, 2)}`
                                        : `${fmtNum(stop.pos)}%`}
                                </text>
                            </g>
                        );
                    })}
                </>
            );
        }
    } else {
        const c = radialCenter(gradient.cx, gradient.cy, axisBox);
        const px = c.x;
        const py = c.y;
        const hx = px + (gradient.rx / 100) * axisBox.w;
        const hy = py + (gradient.ry / 100) * axisBox.h;
        const explicit = gradient.shape === 'ellipse' && gradient.size === 'explicit';

        handles = (
            <>
                <line
                    x1={px - 11}
                    y1={py}
                    x2={px + 11}
                    y2={py}
                    stroke="rgba(255, 255, 255, 0.55)"
                    strokeWidth={1}
                />
                <line
                    x1={px}
                    y1={py - 11}
                    x2={px}
                    y2={py + 11}
                    stroke="rgba(255, 255, 255, 0.55)"
                    strokeWidth={1}
                />
                {explicit && (
                    <>
                        <line
                            x1={px}
                            y1={py}
                            x2={hx}
                            y2={py}
                            stroke="rgba(59, 130, 246, 0.7)"
                            strokeWidth={1}
                        />
                        <line
                            x1={px}
                            y1={py}
                            x2={px}
                            y2={hy}
                            stroke="rgba(59, 130, 246, 0.7)"
                            strokeWidth={1}
                        />
                    </>
                )}
                <g className={`${pe} cursor-move touch-none`} onPointerDown={onCenterPointerDown}>
                    <circle cx={px} cy={py} r={14} fill="transparent" />
                    <circle cx={px} cy={py} r={5.5} fill="#fff" stroke="#3b82f6" strokeWidth={2} />
                </g>
                {explicit && (
                    <>
                        <g
                            className={`${pe} cursor-ew-resize touch-none`}
                            onPointerDown={(e) => onRadiusPointerDown(e, 'rx')}
                        >
                            <rect x={hx - 9} y={py - 9} width={18} height={18} fill="transparent" />
                            <rect
                                x={hx - 4.5}
                                y={py - 4.5}
                                width={9}
                                height={9}
                                fill="#fff"
                                stroke="#3b82f6"
                                strokeWidth={2}
                                transform={`rotate(45 ${hx} ${py})`}
                            />
                        </g>
                        <g
                            className={`${pe} cursor-ns-resize touch-none`}
                            onPointerDown={(e) => onRadiusPointerDown(e, 'ry')}
                        >
                            <rect x={px - 9} y={hy - 9} width={18} height={18} fill="transparent" />
                            <rect
                                x={px - 4.5}
                                y={hy - 4.5}
                                width={9}
                                height={9}
                                fill="#fff"
                                stroke="#3b82f6"
                                strokeWidth={2}
                                transform={`rotate(45 ${px} ${hy})`}
                            />
                        </g>
                    </>
                )}
            </>
        );
    }

    // z-[35]: выше угловых хэндлов блока (z-30); ниже попапов/плашек z-40;
    // корень pointer-events-none
    return (
        <svg className="pointer-events-none absolute inset-0 z-[35] h-full w-full overflow-visible">
            {handles}
        </svg>
    );
}
