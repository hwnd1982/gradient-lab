import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { BASE_FITS, BLEND_MODES } from '../constants';
import { defaultBlurLayer, defaultLinearGradient, fitLayerPoints, uid } from '../schema';
import { fmtNum, parseRgba, rgbaString } from '../lib/color';
import { blurEdgeIssues } from '../lib/blurEdges';
import { isFullRect } from '../lib/axis';
import {
    fadeAngle,
    fadePointsFromMask,
    insertFadePoint,
    patchFadePoint,
    removeFadePoint,
    setFadePoints,
    type FadePoint,
} from '../lib/blurFade';
import { blurFitKey } from '../lib/blurFit';
import { getImage } from '../lib/imageCache';
import { fitBlockToAspect } from '../lib/validate';
import { useLabStore, type InspectorTab } from '../store';
import type {
    BaseSpec,
    BgLayer,
    BlockState,
    BlurFitLayer,
    LinearGradient,
    StageSpec,
} from '../types';
import { GradientEditor } from './GradientEditor';
import { CompareSection } from './CompareSection';
import { CollapsibleSection } from './ui/CollapsibleSection';
import { ColorField } from './ui/ColorField';
import { NumberField } from './ui/NumberField';
import { SegmentedControl } from './ui/SegmentedControl';
import { SelectField } from './ui/SelectField';
import { Toggle } from './ui/Toggle';
import { UnitSlider } from './ui/UnitSlider';

/** Blob из буфера обмена -> dataURL. */
function readBlobAsDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

/** Строка пересчёта «лейбл / значение»: две линии (лейбл сверху, значение снизу с переносом). */
function HintRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex w-full min-w-0 flex-col gap-0.5">
            <span className="text-[10px] leading-none text-lab-muted">{label}</span>
            <span className="w-full min-w-0 font-mono text-[11px] leading-snug tabular-nums break-words text-lab-text">
                {value}
            </span>
        </div>
    );
}

/** Строка «метка — значение» для панели подбора. */
function StatRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex items-baseline justify-between gap-2 font-mono text-[10px] leading-snug">
            <span className="text-lab-muted">{label}</span>
            <span className="text-lab-text">{value}</span>
        </div>
    );
}

/**
 * Роли двух blur-слоёв стандарта: нижний (::before) — малый радиус, затухание
 * выше; верхний (::after) — радиус больше, накладывается на вторую половину
 * затухания нижнего. max — потолок слайдера радиуса.
 */
const BLUR_ROLE = [
    {
        name: 'Нижний блюр',
        pseudo: '::before',
        max: 10,
    },
    {
        name: 'Верхний блюр',
        pseudo: '::after',
        max: 40,
    },
] as const;

/**
 * Стандартные точки затухания по роли слоя — дефолт «4 зоны» (0 → 0.5 → 1,
 * тот же, что в стартовом примере): закрывает большинство случаев, дальше
 * точки правятся, добавляются и убираются.
 */
function defaultFadePoints(index: number): FadePoint[] {
    return fadePointsFromMask(defaultBlurLayer(index).mask) ?? [];
}

/**
 * Пересчёт величин кропа в величины макета: pxcss = px лабы / scale;
 * rem = pxcss / remBase; % макета = pxcss / designWidth · 100. Показывает
 * радиусы блюров live, агент считает сам по формуле из API.md.
 */
function ExportRecalcPanel() {
    const state = useLabStore((s) => s.state);
    const update = useLabStore((s) => s.update);
    const ex = state.export;

    // значения в одну строку с разделителем «·», округление до 1 знака —
    // чтобы хвосты не вылезали за панель при любых числах
    const chain = (pxcss: number): string =>
        `${fmtNum(pxcss, 1)}px · ${fmtNum(pxcss / ex.remBase, 1)}rem · ${fmtNum((pxcss / ex.designWidth) * 100, 1)}% макета`;

    return (
        <div className="flex flex-col gap-2 border-t border-lab-border pt-2.5">
            <span className="text-[11px] leading-none text-lab-muted">Пересчёт в макет</span>
            <div className="grid grid-cols-3 gap-2">
                <NumberField
                    label="Scale"
                    value={ex.scale}
                    min={1}
                    step={0.5}
                    onChange={(v) =>
                        update((d) => {
                            d.export.scale = v;
                        })
                    }
                />
                <NumberField
                    label="rem base"
                    value={ex.remBase}
                    min={1}
                    onChange={(v) =>
                        update((d) => {
                            d.export.remBase = v;
                        })
                    }
                />
                <NumberField
                    label="Макет, px"
                    value={ex.designWidth}
                    min={100}
                    onChange={(v) =>
                        update((d) => {
                            d.export.designWidth = v;
                        })
                    }
                />
            </div>
            {state.blur.enabled &&
                state.blur.layers.map(
                    (layer, i) =>
                        layer.visible && (
                            <HintRow
                                key={layer.id}
                                label={`блюр ${i + 1} радиус ${fmtNum(layer.radius)}px`}
                                value={chain(layer.radius / ex.scale)}
                            />
                        )
                )}
            <p className="text-[10px] leading-relaxed text-lab-muted">
                px макета = px лаборатории / scale; rem = px / remBase
            </p>
        </div>
    );
}

const LINEARITY_TEXT: Record<BlurFitLayer['linearity'], string> = {
    linear: 'линейно',
    'ease-in': 'медленный старт',
    'ease-out': 'быстрый старт',
};

/**
 * Подбор двух блюров по референсу (analysis.blurFit): сначала верхняя граница
 * 1-го блюра, ниже — 2-го, затем прозрачность точек, затухание и разница
 * радиусов. «Применить подбор» записывает радиусы, ось и точки затухания
 * (позиция + прозрачность) обоим слоям.
 */
function BlurFitPanel() {
    const state = useLabStore((s) => s.state);
    const stored = useLabStore((s) => s.blurFit);
    const update = useLabStore((s) => s.update);
    const hasRef = state.compare.refImage !== null;
    const fit = stored?.fit ?? null;
    // после смены резкого кадра, референса или оси подбор пересчитывается
    const computing = hasRef && (stored === null || stored.key !== blurFitKey(state));

    const apply = () => {
        if (fit === null) return;
        update((d) => {
            d.blur.enabled = true;
            // один блюр крупнее нижнего — это верхний (::after); нижний выключается
            const upperOnly = fit.layers.length === 1 && fit.layers[0].radius > BLUR_ROLE[0].max;
            if (upperOnly) {
                const lower = d.blur.layers[0] ?? (d.blur.layers[0] = defaultBlurLayer(0));
                lower.visible = false;
            }
            fit.layers.forEach((f, i) => {
                // блюров всегда два: недостающие слои создаются по ролям
                const index = upperOnly ? 1 : i;
                const layer = d.blur.layers[index] ?? (d.blur.layers[index] = defaultBlurLayer(index));
                layer.visible = true;
                layer.radius = f.radius;
                layer.rect = { x: 0, y: 0, w: 100, h: 100 };
                setFadePoints(
                    layer,
                    fitLayerPoints(f).map((p) => ({ id: uid(), pos: p.pos, alpha: p.alpha })),
                    fit.angle
                );
            });
        });
    };

    return (
        <div className="flex flex-col gap-2.5 rounded-lg border border-lab-border bg-lab-panel2/60 p-2.5">
            <span className="text-[11px] font-medium tracking-wide text-lab-muted uppercase">
                Подбор по макету
            </span>
            {!hasRef ? (
                <p className="text-[10px] leading-relaxed text-lab-muted">
                    Загрузите скриншот макета во вкладке «Макет» — анализ найдёт границы обоих
                    блюров, прозрачность точек затухания и радиусы
                </p>
            ) : computing ? (
                <p className="text-[10px] leading-relaxed text-lab-muted">
                    Считаю… референс сравнивается с резким кадром блока
                </p>
            ) : fit === null ? (
                <p className="text-[10px] leading-relaxed text-lab-muted">
                    Блюр в референсе не найден: нужна резкая картинка в блоке (та же, что в макете),
                    совпадение кадров и ось затухания (угол маски нижнего блюра)
                </p>
            ) : (
                <>
                    {fit.layers.map((l, i) => {
                        const pts = fitLayerPoints(l);
                        return (
                            <div key={i} className="flex flex-col gap-1">
                                <span className="text-[10px] leading-none text-lab-text">
                                    {i + 1}-й блюр
                                    {fit.layers.length === 1 && l.radius > BLUR_ROLE[0].max
                                        ? ' (верхний, ::after)'
                                        : i === 0
                                          ? ' (нижний, ::before)'
                                          : ' (верхний, ::after)'}
                                </span>
                                <StatRow
                                    label="граница · середина · полный"
                                    value={`${l.start}% · ${l.mid}% · ${l.end}%`}
                                />
                                <StatRow
                                    label="прозрачность точек"
                                    value={pts.map((p) => fmtNum(p.alpha, 2)).join(' · ')}
                                />
                                <StatRow label="затухание" value={LINEARITY_TEXT[l.linearity]} />
                                <StatRow label="радиус" value={`${l.radius}px`} />
                            </div>
                        );
                    })}
                    <StatRow
                        label="радиусы"
                        value={
                            fit.radiusRatio !== null
                                ? `различаются в ${fit.radiusRatio}×`
                                : 'второй блюр не найден'
                        }
                    />
                    <StatRow label="точность" value={`${Math.round(fit.confidence * 100)}%`} />
                    <button
                        type="button"
                        title="Записать радиусы, ось и точки затухания с прозрачностью обоим блюрам; на холсте появятся их точки"
                        className="cursor-pointer rounded-md border border-transparent bg-lab-accent px-2.5 py-1.5 text-xs text-white hover:border-lab-accent"
                        onClick={apply}
                    >
                        Применить подбор
                    </button>
                </>
            )}
        </div>
    );
}

/**
 * Карточка blur-слоя: видимость, радиус, ось затухания и точки маски — у
 * каждой позиция и прозрачность (дефолт «4 зоны»: 0 → 0.5 → 1); точки
 * добавляются и убираются. Клик по заголовку делает слой активным на холсте
 * (линия, точки и границы зон). Легаси-поля слоя (область, заливка)
 * редакторов не имеют — только приведение к стандарту.
 */
function BlurLayerCard({ index }: { index: number }) {
    const layer = useLabStore((s) => s.state.blur.layers[index]);
    const state = useLabStore((s) => s.state);
    const isActive = useLabStore(
        (s) => s.activeTarget.kind === 'blurMask' && s.activeTarget.layer === index
    );
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const selectBlurLayer = useLabStore((s) => s.selectBlurLayer);
    if (layer === undefined) return null;
    const role = BLUR_ROLE[index] ?? BLUR_ROLE[1];
    // потолок слайдера не ниже текущего радиуса (легаси-слои с большим радиусом)
    const radiusMax = Math.max(role.max, Math.ceil(layer.radius));
    const points = fadePointsFromMask(layer.mask);
    const setPoints = (pts: FadePoint[], transient = false, angle?: number) =>
        update(
            (d) => {
                const l = d.blur.layers[index];
                if (l) setFadePoints(l, pts, angle);
            },
            { transient }
        );
    const edgeIssue = blurEdgeIssues(state).find((issue) => issue.layer === index) ?? null;

    return (
        <div
            className={`flex flex-col gap-2.5 rounded-lg border p-2.5 ${
                isActive ? 'border-lab-accent bg-lab-panel2' : 'border-lab-border bg-lab-panel2/60'
            }`}
        >
            <div className="flex items-center gap-2">
                <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                    title="Сделать слой активным на холсте: линия, точки и границы зон"
                    onClick={() => selectBlurLayer(index)}
                >
                    <span className="text-[11px] leading-none text-lab-text">
                        {index + 1} · {role.name}
                    </span>
                    <span className="font-mono text-[10px] leading-none text-lab-muted">
                        {role.pseudo}
                    </span>
                </button>
                <Toggle
                    checked={layer.visible}
                    onChange={(v) =>
                        update((d) => {
                            const l = d.blur.layers[index];
                            if (l) l.visible = v;
                        })
                    }
                />
            </div>
            <UnitSlider
                label="Радиус"
                unit="px"
                value={layer.radius}
                min={0}
                max={radiusMax}
                step={0.5}
                onChange={(v, continuous) =>
                    update(
                        (d) => {
                            const l = d.blur.layers[index];
                            if (l) l.radius = v;
                        },
                        { transient: continuous === true }
                    )
                }
                onGestureStart={pushHistory}
            />
            {layer.mask === null ? (
                <button
                    type="button"
                    className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                    onClick={() => setPoints(defaultFadePoints(index), false, 180)}
                >
                    Включить затухание (4 зоны)
                </button>
            ) : points === null ? (
                <div className="flex flex-col gap-1.5">
                    <p className="text-[10px] leading-relaxed text-lab-muted">
                        Маска радиальная (старый формат) — точки затухания задаются линейной маской
                    </p>
                    <button
                        type="button"
                        className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                        onClick={() => setPoints(defaultFadePoints(index), false, 180)}
                    >
                        Линейное затухание
                    </button>
                </div>
            ) : (
                <>
                    <div className="w-[88px]">
                        <NumberField
                            label="Угол оси, °"
                            value={fadeAngle(layer)}
                            step={1}
                            onChange={(v) => setPoints(points, false, v)}
                        />
                    </div>
                    <div className="flex flex-col gap-2 border-t border-lab-border pt-2.5">
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] leading-none text-lab-muted">Точки затухания</span>
                            <button
                                type="button"
                                title="Точка в середине самого длинного отрезка: прозрачность интерполируется, вид не меняется"
                                className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2 py-1 text-[11px] leading-none text-lab-muted hover:border-lab-accent hover:text-lab-text"
                                onClick={() => setPoints(insertFadePoint(points))}
                            >
                                + Точка
                            </button>
                        </div>
                        {points.map((p, k) => (
                            <div
                                key={p.id}
                                className="flex flex-col gap-2 rounded-md border border-lab-border/70 p-2"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[11px] leading-none text-lab-text">
                                        Точка {k + 1}
                                    </span>
                                    <button
                                        type="button"
                                        title="Удалить точку"
                                        aria-label={`Удалить точку ${k + 1}`}
                                        disabled={points.length <= 1}
                                        className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2 py-1 text-xs leading-none text-lab-muted hover:border-lab-accent hover:text-lab-text disabled:cursor-default disabled:opacity-40"
                                        onClick={() => setPoints(removeFadePoint(points, p.id))}
                                    >
                                        ×
                                    </button>
                                </div>
                                <UnitSlider
                                    label="Позиция"
                                    unit="%"
                                    value={p.pos}
                                    min={0}
                                    max={100}
                                    step={0.1}
                                    onChange={(v, continuous) =>
                                        setPoints(patchFadePoint(points, p.id, { pos: v }), continuous === true)
                                    }
                                    onGestureStart={pushHistory}
                                />
                                <UnitSlider
                                    label="Прозрачность"
                                    value={p.alpha}
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    onChange={(v, continuous) =>
                                        setPoints(patchFadePoint(points, p.id, { alpha: v }), continuous === true)
                                    }
                                    onGestureStart={pushHistory}
                                />
                            </div>
                        ))}
                    </div>
                </>
            )}
            {!isFullRect(layer.rect) && (
                <div className="flex flex-col gap-1.5">
                    {edgeIssue !== null && (
                        <p className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-400">
                            Слой ограничен областью (старый формат) — у кромки видна резкая граница
                            блюра
                        </p>
                    )}
                    <button
                        type="button"
                        title="Слой всегда растянут на всю область"
                        className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                        onClick={() =>
                            update((d) => {
                                const l = d.blur.layers[index];
                                if (l) l.rect = { x: 0, y: 0, w: 100, h: 100 };
                            })
                        }
                    >
                        Растянуть на всю область
                    </button>
                </div>
            )}
            {(layer.gradient !== null || layer.background !== null) && (
                <button
                    type="button"
                    title="Заливка blur-слоя — старый формат; затемнение задаётся во вкладке «Затемнение»"
                    className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                    onClick={() =>
                        update((d) => {
                            const l = d.blur.layers[index];
                            if (l) {
                                l.gradient = null;
                                l.background = null;
                            }
                        })
                    }
                >
                    Убрать заливку слоя
                </button>
            )}
        </div>
    );
}

/** Вкладка «Блюр»: всегда два blur-слоя (::before и ::after) + подбор по макету. */
function BlurTab() {
    const blur = useLabStore((s) => s.state.blur);
    const update = useLabStore((s) => s.update);

    // всегда два блюра: недостающие слои создаются по ролям
    const fillLayers = (d: BlockState) => {
        while (d.blur.layers.length < 2) {
            d.blur.layers.push(defaultBlurLayer(d.blur.layers.length));
        }
    };

    return (
        <div className="flex flex-col gap-3">
            <Toggle
                label="Блюр — два псевдоэлемента"
                checked={blur.enabled}
                onChange={(v) => {
                    update((d) => {
                        d.blur.enabled = v;
                        if (v) fillLayers(d);
                    });
                    // первый слой сразу активен на холсте
                    if (v) useLabStore.getState().selectBlurLayer(0);
                }}
            />
            {blur.enabled && (
                <>
                    {blur.layers.map((layer, i) => (
                        <BlurLayerCard key={layer.id} index={i} />
                    ))}
                    {blur.layers.length < 2 && (
                        <button
                            type="button"
                            title="Верхний блюр: ::after с большим радиусом поверх нижнего"
                            className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                            onClick={() =>
                                update((d) => {
                                    fillLayers(d);
                                })
                            }
                        >
                            + Верхний блюр (::after)
                        </button>
                    )}
                    <p className="text-[10px] leading-relaxed text-lab-muted">
                        Нижний (::before) — малый радиус 5–6 px, затухает выше; верхний (::after) —
                        радиус 10–30 px, накладывается на вторую половину затухания нижнего. Оба на
                        всю область; маска каждого — точки затухания по оси (старт — 0 → 0.5 → 1):
                        у каждой точки своя позиция и прозрачность
                    </p>
                    <BlurFitPanel />
                </>
            )}
        </div>
    );
}

/** Затемнение по умолчанию: тёмный градиент книзу (под текст читается низ карточки). */
function defaultVeilGradient(): LinearGradient {
    return defaultLinearGradient(180, [
        { id: uid(), pos: 0, color: '#101010', alpha: 0 },
        { id: uid(), pos: 100, color: '#101010', alpha: 0.6 },
    ]);
}

function defaultVeilLayer(): BgLayer {
    return {
        id: uid(),
        visible: true,
        opacity: 1,
        blend: 'normal',
        gradient: defaultVeilGradient(),
        rect: { x: 0, y: 0, w: 100, h: 100 },
    };
}

const veilCardClass = (isActive: boolean): string =>
    `flex flex-col gap-2.5 rounded-lg border p-2.5 ${
        isActive ? 'border-lab-accent bg-lab-panel2' : 'border-lab-border bg-lab-panel2/60'
    }`;

const smallBtn =
    'cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text';
const iconBtn =
    'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-lab-border bg-lab-panel2 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text';

/**
 * Вкладка «Затемнение»: обёртка с двумя псевдоэлементами (::before и ::after),
 * лежит под блюром — используется, когда макет темнее резкого кадра.
 * Клик по заголовку делает псевдоэлемент активным на холсте.
 */
function VeilTab() {
    const layers = useLabStore((s) => s.state.layers);
    const activeTarget = useLabStore((s) => s.activeTarget);
    const underlay = useLabStore((s) => s.state.blur.underlay);
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const selectVeilLayer = useLabStore((s) => s.selectVeilLayer);
    const underlayParsed = underlay.color
        ? (parseRgba(underlay.color) ?? { hex: '#000000', alpha: 0.45 })
        : null;

    const addVeil = () => {
        update((d) => {
            d.layers.push(defaultVeilLayer());
        });
        selectVeilLayer(useLabStore.getState().state.layers.length - 1);
    };

    return (
        <div className="flex flex-col gap-3">
            <p className="text-[10px] leading-relaxed text-lab-muted">
                Затемнение — обёртка <span className="font-mono">.gradient-block__veil</span> с двумя
                псевдоэлементами, лежит под блюром. Нужно не всегда — добавляй, когда карточка в
                макете темнее резкого кадра
            </p>
            {layers.map((layer, i) => (
                <div
                    key={layer.id}
                    className={veilCardClass(
                        activeTarget.kind === 'layer' && activeTarget.index === i
                    )}
                >
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            className="min-w-0 flex-1 cursor-pointer text-left"
                            title="Сделать псевдоэлемент активным на холсте"
                            onClick={() => selectVeilLayer(i)}
                        >
                            <span className="text-[11px] leading-none text-lab-text">
                                Затемнение
                            </span>{' '}
                            <span className="font-mono text-[10px] leading-none text-lab-muted">
                                {i === 0 ? '::before' : i === 1 ? '::after' : `::псевдо ${i + 1}`}
                            </span>
                        </button>
                        <Toggle
                            checked={layer.visible}
                            onChange={(v) =>
                                update((d) => {
                                    const l = d.layers[i];
                                    if (l) l.visible = v;
                                })
                            }
                        />
                        <button
                            type="button"
                            title="Убрать затемнение"
                            className={iconBtn}
                            onClick={() => {
                                update((d) => {
                                    d.layers.splice(i, 1);
                                });
                                // индексы слоёв после удаления сдвинулись — активный остаётся в пределах
                                selectVeilLayer(Math.max(0, Math.min(i, layers.length - 2)));
                            }}
                        >
                            ×
                        </button>
                    </div>
                    {!isFullRect(layer.rect) && (
                        <button
                            type="button"
                            title="Растянуть псевдоэлемент на всю область"
                            className={smallBtn}
                            onClick={() =>
                                update((d) => {
                                    const l = d.layers[i];
                                    if (l) l.rect = { x: 0, y: 0, w: 100, h: 100 };
                                })
                            }
                        >
                            Во весь блок
                        </button>
                    )}
                    <GradientEditor target={{ kind: 'layer', index: i }} showLayerControls={false} />
                </div>
            ))}
            {layers.length < 2 && (
                <button
                    type="button"
                    className={smallBtn}
                    onClick={addVeil}
                >
                    {layers.length === 0 ? 'Добавить затемнение' : '+ Затемнение (::after)'}
                </button>
            )}
            {underlay.enabled && (
                <div className="flex flex-col gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5">
                    <span className="text-[10px] leading-relaxed text-amber-200">
                        Подложка затемнения старого формата включена в этом стейте и рендерится под
                        блюром
                    </span>
                    <Toggle
                        label="Подложка затемнения"
                        checked={underlay.enabled}
                        onChange={(v) =>
                            update((d) => {
                                d.blur.underlay.enabled = v;
                            })
                        }
                    />
                    {underlay.gradient !== null && (
                        <GradientEditor target={{ kind: 'underlay' }} showLayerControls={false} />
                    )}
                    {underlay.gradient === null && underlayParsed !== null && (
                        <>
                            <ColorField
                                label="Цвет подложки"
                                value={underlayParsed.hex}
                                onChange={(hex, continuous) =>
                                    update(
                                        (d) => {
                                            d.blur.underlay.color = rgbaString(
                                                hex,
                                                underlayParsed.alpha
                                            );
                                        },
                                        { transient: continuous === true }
                                    )
                                }
                                onGestureStart={pushHistory}
                                onClear={() =>
                                    update((d) => {
                                        d.blur.underlay.color = null;
                                    })
                                }
                            />
                            <UnitSlider
                                label="Прозрачность подложки"
                                value={underlayParsed.alpha}
                                min={0}
                                max={1}
                                step={0.01}
                                onChange={(v, continuous) =>
                                    update(
                                        (d) => {
                                            d.blur.underlay.color = rgbaString(underlayParsed.hex, v);
                                        },
                                        { transient: continuous === true }
                                    )
                                }
                                onGestureStart={pushHistory}
                            />
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

/** Вкладка «Карточка»: геометрия блока и её фон (цвет / градиент / картинка). */
function CardTab() {
    const state = useLabStore((s) => s.state);
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const fileRef = useRef<HTMLInputElement>(null);

    const patchBase = (patch: Partial<BaseSpec>, transient = false) => {
        update(
            (d) => {
                Object.assign(d.base, patch);
            },
            { transient }
        );
    };

    const onPickFile = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            update((d) => {
                d.base.kind = 'image';
                d.base.image = String(reader.result);
            });
        };
        reader.readAsDataURL(file);
        e.target.value = '';
    };

    // подгонка w/h под аспект натурального размера картинки: сохраняется та
    // сторона, чья относительная правка меньше (меньшая деформация блока)
    const fitBlockToImage = () => {
        const src = state.base.image;
        if (src === null) return;
        getImage(src)
            .then((img) => {
                if (img.naturalWidth === 0 || img.naturalHeight === 0) return;
                const fit = fitBlockToAspect(
                    state.w,
                    state.h,
                    img.naturalWidth / img.naturalHeight
                );
                update((d) => {
                    d.w = fit.w;
                    d.h = fit.h;
                });
            })
            .catch(() => {
                // картинка не загрузилась — оставляем размеры как есть
            });
    };

    return (
        <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2">
                <NumberField
                    label="Ширина, px"
                    value={state.w}
                    min={24}
                    onChange={(v) =>
                        update((d) => {
                            d.w = v;
                        })
                    }
                />
                <NumberField
                    label="Высота, px"
                    value={state.h}
                    min={24}
                    onChange={(v) =>
                        update((d) => {
                            d.h = v;
                        })
                    }
                />
                <NumberField
                    label="Радиус, px"
                    value={state.radius}
                    min={0}
                    onChange={(v) =>
                        update((d) => {
                            d.radius = v;
                        })
                    }
                />
                <SelectField
                    label="Наложение блока"
                    value={state.blockBlend}
                    options={BLEND_MODES}
                    onChange={(v) =>
                        update((d) => {
                            d.blockBlend = v;
                        })
                    }
                />
                <NumberField
                    label="X, px"
                    value={state.x}
                    onChange={(v) =>
                        update((d) => {
                            d.x = v;
                        })
                    }
                />
                <NumberField
                    label="Y, px"
                    value={state.y}
                    onChange={(v) =>
                        update((d) => {
                            d.y = v;
                        })
                    }
                />
            </div>
            <SegmentedControl
                value={state.base.kind}
                options={[
                    { value: 'color' as const, label: 'Цвет' },
                    { value: 'gradient' as const, label: 'Градиент' },
                    { value: 'image' as const, label: 'Картинка' },
                ]}
                onChange={(v) => patchBase({ kind: v })}
            />
            {state.base.kind === 'color' ? (
                <ColorField
                    label="Цвет карточки"
                    value={state.base.color}
                    onChange={(hex, continuous) => patchBase({ color: hex }, continuous === true)}
                    onGestureStart={pushHistory}
                />
            ) : state.base.kind === 'gradient' ? (
                <GradientEditor target={{ kind: 'base' }} showLayerControls={false} />
            ) : (
                <div className="flex flex-col gap-2.5">
                    <input
                        ref={fileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={onPickFile}
                    />
                    <div className="flex items-center gap-2">
                        {state.base.image && (
                            <img
                                src={state.base.image}
                                alt=""
                                className="h-8 w-12 shrink-0 rounded border border-lab-border object-cover"
                            />
                        )}
                        <button
                            type="button"
                            className="min-w-0 flex-1 cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2 py-1.5 text-xs hover:border-lab-accent"
                            onClick={() => fileRef.current?.click()}
                        >
                            {state.base.image ? 'Заменить картинку' : 'Загрузить'}
                        </button>
                        {state.base.image && (
                            <button
                                type="button"
                                title="Убрать картинку"
                                className={iconBtn}
                                onClick={() => patchBase({ image: null })}
                            >
                                ×
                            </button>
                        )}
                    </div>
                    <SelectField
                        label="Вписывание"
                        value={state.base.fit}
                        options={BASE_FITS}
                        onChange={(v) => patchBase({ fit: v })}
                    />
                    <button
                        type="button"
                        className={`${smallBtn} disabled:cursor-default disabled:opacity-40`}
                        disabled={state.base.image === null}
                        title="Ширина/высота под аспект натурального размера картинки (меньшая деформация)"
                        onClick={fitBlockToImage}
                    >
                        Подогнать блок под картинку
                    </button>
                    <UnitSlider
                        label="Позиция X"
                        unit="%"
                        value={state.base.posX}
                        min={0}
                        max={100}
                        step={1}
                        onChange={(v, continuous) => patchBase({ posX: v }, continuous === true)}
                        onGestureStart={pushHistory}
                    />
                    <UnitSlider
                        label="Позиция Y"
                        unit="%"
                        value={state.base.posY}
                        min={0}
                        max={100}
                        step={1}
                        onChange={(v, continuous) => patchBase({ posY: v }, continuous === true)}
                        onGestureStart={pushHistory}
                    />
                    <p className="text-[10px] leading-relaxed text-lab-muted">
                        Для подбора по макету картинка блока — резкий кадр (без блюра), макет — та же
                        карточка с блюром
                    </p>
                </div>
            )}
            <ExportRecalcPanel />
        </div>
    );
}

/** Фон под карточкой (стейдж): по нему виден динамический блюр — содержимое за блоком. */
function StageSection() {
    const state = useLabStore((s) => s.state);
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const stageFileRef = useRef<HTMLInputElement>(null);
    const [clipboardNote, setClipboardNote] = useState<string | null>(null);

    const patchStage = (patch: Partial<StageSpec>, transient = false) => {
        update(
            (d) => {
                Object.assign(d.stage, patch);
            },
            { transient }
        );
    };

    const setStageImage = (dataUrl: string) => {
        update((d) => {
            d.stage.bg = 'image';
            d.stage.image = dataUrl;
        });
    };

    const onStagePickFile = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file && file.type.startsWith('image/')) {
            const reader = new FileReader();
            reader.onload = () => setStageImage(String(reader.result));
            reader.readAsDataURL(file);
        }
        e.target.value = '';
    };

    // буфер обмена через Async Clipboard API (отличается от Ctrl+V -> compare.refImage)
    const onStageClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const type = item.types.find((t) => t.startsWith('image/'));
                if (type === undefined) continue;
                setStageImage(await readBlobAsDataUrl(await item.getType(type)));
                setClipboardNote(null);
                return;
            }
            setClipboardNote('В буфере нет картинки');
        } catch {
            setClipboardNote(
                'Буфер недоступен, используй Ctrl+V в поле референса или загрузи файл'
            );
        }
    };

    return (
        <>
            <SegmentedControl
                value={state.stage.bg}
                options={[
                    { value: 'checker' as const, label: 'Шахматка' },
                    { value: 'solid' as const, label: 'Цвет' },
                    { value: 'image' as const, label: 'Картинка' },
                ]}
                onChange={(v) => patchStage({ bg: v })}
            />
            {state.stage.bg === 'solid' && (
                <ColorField
                    label="Цвет фона"
                    value={state.stage.color}
                    onChange={(hex, continuous) => patchStage({ color: hex }, continuous === true)}
                    onGestureStart={pushHistory}
                />
            )}
            {state.stage.bg === 'image' && (
                <>
                    <input
                        ref={stageFileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={onStagePickFile}
                    />
                    {state.stage.image !== null ? (
                        <div className="flex items-center gap-2">
                            <img
                                src={state.stage.image}
                                alt=""
                                className="h-8 w-12 shrink-0 rounded border border-lab-border object-cover"
                            />
                            <button
                                type="button"
                                className="min-w-0 flex-1 cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2 py-1.5 text-xs hover:border-lab-accent"
                                onClick={() => stageFileRef.current?.click()}
                            >
                                Заменить
                            </button>
                            <button
                                type="button"
                                title="Убрать картинку"
                                className={iconBtn}
                                onClick={() =>
                                    patchStage({
                                        image: null,
                                        x: 0,
                                        y: 0,
                                        scale: 100,
                                    })
                                }
                            >
                                ×
                            </button>
                        </div>
                    ) : (
                        <div
                            className="flex cursor-pointer flex-col items-center gap-1 rounded-md border border-dashed border-lab-border px-3 py-4 text-center hover:border-lab-accent"
                            onClick={() => stageFileRef.current?.click()}
                        >
                            <span className="text-xs">Перетащите картинку на стейдж</span>
                            <span className="text-[10px]">или кликните для выбора файла</span>
                        </div>
                    )}
                    <button
                        type="button"
                        className={smallBtn}
                        onClick={() => void onStageClipboard()}
                    >
                        Из буфера
                    </button>
                    {clipboardNote !== null && (
                        <p className="text-[10px] leading-relaxed text-lab-muted">
                            {clipboardNote}
                        </p>
                    )}
                    <div className="grid grid-cols-2 gap-2">
                        <NumberField
                            label="X, px"
                            value={state.stage.x}
                            onChange={(v) => patchStage({ x: v })}
                        />
                        <NumberField
                            label="Y, px"
                            value={state.stage.y}
                            onChange={(v) => patchStage({ y: v })}
                        />
                    </div>
                    <div className="grid grid-cols-[1fr_auto] items-end gap-2">
                        <NumberField
                            label="Масштаб, %"
                            value={state.stage.scale}
                            min={1}
                            step={1}
                            onChange={(v) => patchStage({ scale: v })}
                        />
                        <button
                            type="button"
                            title="Сбросить смещение и масштаб картинки"
                            className={smallBtn}
                            onClick={() => patchStage({ x: 0, y: 0, scale: 100 })}
                        >
                            Сбросить вид
                        </button>
                    </div>
                </>
            )}
            <Toggle
                label="Динамический блюр (без изоляции)"
                checked={!state.stage.isolated}
                onChange={(v) => patchStage({ isolated: !v })}
            />
            <p className="text-[10px] leading-relaxed text-lab-muted">
                Включено — блюр размывает то, что лежит за карточкой (картинка фона, содержимое
                страницы). Выключено — только содержимое самой карточки, как с isolation на
                родителе. Пустое место стейджа перетаскивает фон
            </p>
        </>
    );
}

const TABS: { value: InspectorTab; label: string }[] = [
    { value: 'veil', label: 'Затемнение' },
    { value: 'blur', label: 'Блюр' },
    { value: 'card', label: 'Карточка' },
    { value: 'ref', label: 'Макет' },
];

/**
 * Правая панель — вкладки инструмента: Затемнение (обёртка с двумя
 * псевдоэлементами), Блюр (два псевдоэлемента + подбор по макету), Карточка
 * (блок и её фон), Макет (референс и режимы сравнения). Анализ — отдельная
 * всегда-видимая панель левее (AnalysisPanel). Открытая вкладка определяет,
 * чей слой активен на холсте.
 */
export function Inspector() {
    const tab = useLabStore((s) => s.tab);
    const setTab = useLabStore((s) => s.setTab);

    return (
        <aside className="flex w-[360px] shrink-0 flex-col overflow-y-auto border-l border-lab-border bg-lab-panel">
            <div className="flex shrink-0 gap-1 border-b border-lab-border p-2">
                {TABS.map((t) => (
                    <button
                        key={t.value}
                        type="button"
                        className={`flex-1 cursor-pointer rounded-md px-2 py-1.5 text-xs whitespace-nowrap transition-colors ${
                            tab === t.value
                                ? 'bg-lab-accent text-white'
                                : 'text-lab-muted hover:bg-lab-panel2 hover:text-lab-text'
                        }`}
                        onClick={() => setTab(t.value)}
                    >
                        {t.label}
                    </button>
                ))}
            </div>
            {tab === 'blur' && (
                <div className="flex flex-col gap-3 p-4">
                    <BlurTab />
                </div>
            )}
            {tab === 'veil' && (
                <div className="flex flex-col gap-3 p-4">
                    <VeilTab />
                </div>
            )}
            {tab === 'card' && (
                <>
                    <div className="flex flex-col gap-3 p-4">
                        <CardTab />
                    </div>
                    <CollapsibleSection title="Фон под карточкой" defaultOpen={false}>
                        <StageSection />
                    </CollapsibleSection>
                </>
            )}
            {tab === 'ref' && (
                <div className="flex flex-col gap-3 p-4">
                    <CompareSection />
                </div>
            )}
        </aside>
    );
}
