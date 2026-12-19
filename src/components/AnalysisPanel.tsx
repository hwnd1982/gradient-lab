import { uid } from '../schema';
import { isAlphaTarget, readGradient, targetFromString, targetToKey } from '../targets';
import { useLabStore } from '../store';
import type { Analysis, AnalysisResidual, CompareSpec } from '../types';
import { NumberField } from './ui/NumberField';

/** Строка «метка — значение» для панели анализа. */
function StatRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex items-baseline justify-between gap-2 font-mono text-[10px] leading-snug">
            <span className="text-lab-muted">{label}</span>
            <span className="text-lab-text">{value}</span>
        </div>
    );
}

/** Подписи классов остатков. */
const RESIDUAL_LABEL: Record<AnalysisResidual['kind'], string> = {
    edge: 'кромка',
    blur: 'blur-зона',
    level: 'уровень',
    approx: 'приблизительно',
};

/** Топ-зоны расхождения: значимые остатки (err > tolerance) по величине. */
function topZones(analysis: Analysis, count = 5): AnalysisResidual[] {
    return [...analysis.residuals]
        .sort((a, b) => b.err - a.err)
        .slice(0, count)
        .sort((a, b) => a.pos - b.pos);
}

/**
 * Отдельная всегда-видимая панель анализа: метрики, вердикт, топ-зоны,
 * ступени, предлагаемые стопы, hint и настройки (допуск, профиль). Вытащена
 * из вкладки «Макет», чтобы не переключать вкладки ради цифр.
 */
export function AnalysisPanel() {
    const compare = useLabStore((s) => s.state.compare);
    const analysis = useLabStore((s) => s.analysis);
    const analysisMarker = useLabStore((s) => s.analysisMarker);
    const activeTarget = useLabStore((s) => s.activeTarget);
    const analysisTarget = useLabStore((s) => s.analysisTarget);
    const analysisProfile = useLabStore((s) => s.analysisProfile);
    const setAnalysisProfile = useLabStore((s) => s.setAnalysisProfile);
    const state = useLabStore((s) => s.state);
    const update = useLabStore((s) => s.update);
    const setSelectedStop = useLabStore((s) => s.setSelectedStop);

    // есть ли градиент у таргета, в который уйдут предложенные стопы (агентский
    // override → таргет самого анализа → активный)
    const suggestedTarget =
        analysis === null
            ? null
            : (analysisTarget ?? (targetFromString(analysis.target) ?? activeTarget));
    const hasActiveGradient =
        suggestedTarget !== null && readGradient(state, suggestedTarget) !== null;

    // предлагаем агентом/юзеру стопы применяем к таргету, для которого считался
    // анализ (агентский override приоритетнее UI-активного); alpha-таргеты
    // (маски, blurBg, underlay — фейд по природе) берут альфу из анализа
    // и чёрный цвет, цветовые — color с альфой 1
    const applySuggested = () => {
        if (analysis === null) return;
        // таргет, для которого реально считался анализ (у активного таргета могло
        // не быть градиента — тогда анализ шёл по фолбэку, и писать надо в него)
        const target =
            analysisTarget ?? (targetFromString(analysis.target) ?? activeTarget);
        const alphaLike = isAlphaTarget(target.kind);
        update((d) => {
            const g = readGradient(d, target);
            if (!g) return;
            g.stops = analysis.suggestedStops.map((ss) => ({
                id: uid(),
                pos: Math.round(ss.pos * 10) / 10,
                color: alphaLike ? '#000000' : (ss.color ?? '#000000'),
                alpha: alphaLike ? (ss.alpha ?? 1) : 1,
            }));
        });
        setSelectedStop(null);
    };

    const patchTolerance = (v: number) =>
        update((d) => {
            Object.assign(d.compare, { tolerance: v } satisfies Partial<CompareSpec>);
        });

    return (
        <aside className="flex w-[320px] shrink-0 flex-col overflow-y-auto border-l border-lab-border bg-lab-panel">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-lab-border p-2">
                <span className="text-[11px] font-medium tracking-wide text-lab-muted uppercase">
                    Анализ
                </span>
                <span className="text-[10px] leading-none text-lab-muted" title="Метрики считаются автоматически ~0.5 c после правок">
                    live
                </span>
            </div>
            <div className="flex min-w-0 flex-col gap-2 p-3">
                {compare.refImage === null ? (
                    <p className="text-[10px] leading-relaxed text-lab-muted">
                        Референса нет — загрузите скриншот макета во вкладке «Макет»: панель покажет
                        совпадение, вердикт, топ-зоны расхождения и подсказку следующего шага
                    </p>
                ) : (
                    <>
                        <NumberField
                            label="Допуск (tolerance), 0..255"
                            value={compare.tolerance}
                            min={0}
                            max={255}
                            onChange={patchTolerance}
                        />
                        <label
                            className="flex cursor-pointer items-center gap-1.5"
                            title="Ступени и стопы по P60 яркости колонок (ось X) — устойчиво к горизонтальному дрейфу контента, напр. каруселей"
                        >
                            <input
                                type="checkbox"
                                className="accent-lab-accent"
                                checked={analysisProfile === 'columns'}
                                onChange={(e) =>
                                    setAnalysisProfile(e.target.checked ? 'columns' : 'axis')
                                }
                            />
                            <span className="text-[11px] leading-none text-lab-muted">
                                Профиль по колонкам
                            </span>
                        </label>
                        <label
                            className="flex cursor-pointer items-center gap-1.5"
                            title="Медиана вместо одной осевой линии: radial — 16 лучей из центра градиента, linear — 8 параллельных линий вдоль оси. Ось часто попадает в неудачное место фото, агрегат видит всю зону"
                        >
                            <input
                                type="checkbox"
                                className="accent-lab-accent"
                                checked={analysisProfile === 'rays'}
                                onChange={(e) =>
                                    setAnalysisProfile(e.target.checked ? 'rays' : 'axis')
                                }
                            />
                            <span className="text-[11px] leading-none text-lab-muted">
                                По лучам
                            </span>
                        </label>
                        {analysis === null ? (
                            analysisMarker === 'gradientMissing' ? (
                                <p className="text-[10px] leading-relaxed text-lab-muted">
                                    Запрошенный агентом таргет без градиента — анализ невозможен
                                    (слой за диапазоном, маска/градиент не заданы)
                                </p>
                            ) : (
                                <p className="text-[10px] leading-relaxed text-lab-muted">
                                    Метрики считаются автоматически ~0.5 c после правок; heat-карта
                                    расхождений — режим «Анализ» у референса
                                </p>
                            )
                        ) : (
                            <>
                                <StatRow
                                    label="Таргет"
                                    value={
                                        analysisTarget !== null &&
                                        targetToKey(analysisTarget) === analysis.target
                                            ? `${analysis.target} (агент)`
                                            : analysis.target
                                    }
                                />
                                <StatRow label="Ось" value={analysis.axisSpace} />
                                <StatRow
                                    label="Совпадение"
                                    value={`${analysis.matchPercent}% (err < ${analysis.tolerance})`}
                                />
                                {analysis.axisSpace !== 'block' && (
                                    <StatRow
                                        label="Совпадение в зоне"
                                        value={`${analysis.zoneMatchPercent}% (зона x${analysis.zone.x} y${analysis.zone.y} w${analysis.zone.w} h${analysis.zone.h})`}
                                    />
                                )}
                                <StatRow
                                    label="Макс. ошибка"
                                    value={`${analysis.maxError}/255`}
                                />
                                <p className="text-[10px] leading-relaxed text-lab-text">
                                    {analysis.verdict}
                                </p>
                                {topZones(analysis).length > 0 && (
                                    <div className="flex flex-col gap-1">
                                        <span className="text-[10px] leading-none text-lab-muted">
                                            Топ-зоны расхождения (err &gt; допуска)
                                        </span>
                                        {topZones(analysis).map((z) => (
                                            <StatRow
                                                key={`${z.pos}-${z.err}`}
                                                label={`${z.pos}%`}
                                                value={`err ${z.err} · ${RESIDUAL_LABEL[z.kind]}`}
                                            />
                                        ))}
                                    </div>
                                )}
                                {analysis.transitions.length > 0 && (
                                    <div className="flex flex-col gap-1">
                                        <span className="text-[10px] leading-none text-lab-muted">
                                            Ступени референса (pos → уровень)
                                        </span>
                                        {analysis.transitions.map((tr, i) => (
                                            <StatRow
                                                key={`${tr.pos}-${i}`}
                                                label={`${tr.pos}%`}
                                                value={`уровень ${tr.level}`}
                                            />
                                        ))}
                                    </div>
                                )}
                                {analysis.suggestedStops.length > 0 && (
                                    <div className="flex flex-col gap-1">
                                        <span className="text-[10px] leading-none text-lab-muted">
                                            Предлагаемые стопы
                                        </span>
                                        <p className="font-mono text-[10px] leading-snug break-words text-lab-text">
                                            {analysis.suggestedStops
                                                .map((ss) =>
                                                    ss.alpha !== undefined
                                                        ? `${ss.pos}%·a${ss.alpha}`
                                                        : `${ss.pos}%·${ss.color}`
                                                )
                                                .join('  ')}
                                        </p>
                                        <button
                                            type="button"
                                            title={
                                                hasActiveGradient
                                                    ? undefined
                                                    : 'Сначала выберите градиент (слой/маска/blur) в инспекторе'
                                            }
                                            className="cursor-pointer rounded-md border border-lab-border bg-lab-panel px-2 py-1.5 text-[11px] hover:border-lab-accent disabled:cursor-default disabled:opacity-40"
                                            disabled={!hasActiveGradient}
                                            onClick={applySuggested}
                                        >
                                            Применить предложенные стопы
                                        </button>
                                    </div>
                                )}
                                {analysis.hint !== undefined && analysis.hint !== '' && (
                                    <p
                                        className="text-[10px] leading-relaxed text-lab-accent"
                                        title="«Движение к точке» — подсказка следующего шага по методике v3 (факты анализа + журнала)"
                                    >
                                        {analysis.hint}
                                    </p>
                                )}
                            </>
                        )}
                    </>
                )}
            </div>
        </aside>
    );
}
