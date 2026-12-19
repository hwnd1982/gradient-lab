import { z } from 'zod';

export function uid(): string {
    return crypto.randomUUID();
}

export const BlendModeSchema = z.enum([
    'normal',
    'multiply',
    'screen',
    'overlay',
    'darken',
    'lighten',
    'color-dodge',
    'color-burn',
    'hard-light',
    'soft-light',
    'difference',
    'exclusion',
    'hue',
    'saturation',
    'color',
    'luminosity',
]);
export type BlendMode = z.infer<typeof BlendModeSchema>;

export const StopSchema = z.object({
    id: z.string(),
    /** % вдоль оси, может быть вне 0..100 */
    pos: z.number(),
    /** '#rrggbb' */
    color: z.string(),
    alpha: z.number().min(0).max(1),
});
export type Stop = z.infer<typeof StopSchema>;

export const LinearGradientSchema = z.object({
    type: z.literal('linear'),
    /** deg, CSS-конвенция: 0 = to top, 90 = to right */
    angle: z.number(),
    repeating: z.boolean(),
    stops: z.array(StopSchema),
});
export type LinearGradient = z.infer<typeof LinearGradientSchema>;

export const RadialSizeSchema = z.enum([
    'closest-side',
    'closest-corner',
    'farthest-side',
    'farthest-corner',
    'explicit',
]);
export type RadialSize = z.infer<typeof RadialSizeSchema>;

export const RadialGradientSchema = z.object({
    type: z.literal('radial'),
    /** % центра, может быть вне 0..100 */
    cx: z.number(),
    cy: z.number(),
    shape: z.enum(['circle', 'ellipse']),
    size: RadialSizeSchema,
    /** % при size='explicit' */
    rx: z.number(),
    ry: z.number(),
    repeating: z.boolean(),
    stops: z.array(StopSchema),
});
export type RadialGradient = z.infer<typeof RadialGradientSchema>;

export const GradientSchema = z.discriminatedUnion('type', [
    LinearGradientSchema,
    RadialGradientSchema,
]);
export type Gradient = z.infer<typeof GradientSchema>;

/** Область внутри блока, % от блока; x/y могут выходить за 0..100, w/h >= 1. */
export const BlurRectSchema = z.object({
    x: z.number(),
    y: z.number(),
    w: z.number().min(1),
    h: z.number().min(1),
});
export type BlurRect = z.infer<typeof BlurRectSchema>;

export const BgLayerSchema = z.object({
    id: z.string(),
    visible: z.boolean(),
    /** 0..1 */
    opacity: z.number().min(0).max(1),
    blend: BlendModeSchema,
    gradient: GradientSchema,
    /**
     * Область слоя внутри блока, % от блока (x/y могут выходить за 0..100,
     * w/h >= 1). Градиент слоя CSS считает от border-box элемента — ось/центр/
     * радиусы живут в системе rect. .default() — старые стейты без поля
     * остаются валидными.
     */
    rect: BlurRectSchema.default({ x: 0, y: 0, w: 100, h: 100 }),
});
export type BgLayer = z.infer<typeof BgLayerSchema>;

export const BaseSpecSchema = z.object({
    kind: z.enum(['color', 'gradient', 'image']),
    color: z.string(),
    /**
     * заливка базы при kind='gradient', вуаль поверх картинки при kind='image'
     * (альфа-профиль решает видимость: все α=0 — вуаль прозрачна);
     * .default() — старые стейты без поля остаются валидными
     */
    gradient: GradientSchema.default(() =>
        defaultLinearGradient(90, [
            { id: uid(), pos: 0, color: '#101010', alpha: 0 },
            { id: uid(), pos: 100, color: '#101010', alpha: 0 },
        ])
    ),
    /** dataURL загруженной картинки */
    image: z.string().nullable(),
    fit: z.enum(['cover', 'contain', 'fill']),
    posX: z.number(),
    posY: z.number(),
});
export type BaseSpec = z.infer<typeof BaseSpecSchema>;

export const MaskSpecSchema = z.object({
    enabled: z.boolean(),
    gradient: GradientSchema,
});
export type MaskSpec = z.infer<typeof MaskSpecSchema>;

/**
 * Подложка затемнения ПОД blur-элементом (порядок: base → слои → underlay → blur).
 * Без маски и блюра, со своей rect-областью. .default() на всех полях —
 * старые стейты без underlay остаются валидными.
 */
export const BlurUnderlaySchema = z.object({
    enabled: z.boolean(),
    /** область underlay внутри блока, % от блока */
    rect: BlurRectSchema.default({ x: 0, y: 0, w: 100, h: 100 }),
    /** плоский цвет затемнения rgba(...); при заданном gradient игнорируется */
    color: z.string().nullable().default(null),
    /** градиентная заливка underlay */
    gradient: GradientSchema.nullable().default(null),
});
export type BlurUnderlay = z.infer<typeof BlurUnderlaySchema>;

/**
 * Слой backdrop-blur: всегда ДВА на блок — пара псевдоэлементов обёртки.
 * Слой 0 — «нижний» (::before): малый радиус (5–6 px, максимум 10), затухание
 * начинается выше. Слой 1 — «верхний» (::after): радиус 10–30 px, накладывается
 * на вторую половину затухания нижнего; в DOM стоит поверх — его backdrop блюрит
 * уже заблюренный результат слоя 0 в зоне пересечения (как в браузере).
 * Слой растянут на всю область (rect = 0/0/100/100); маска — 4 зоны по оси
 * (fadeMask). .default() на необязательных полях — старые стейты валидны.
 */
export const BlurLayerSchema = z.object({
    id: z.string(),
    visible: z.boolean().default(true),
    /** px, backdrop-filter: blur() */
    radius: z.number(),
    /** опциональный цвет подложки rgba(...) — легаси-поле; при заданном gradient игнорируется */
    background: z.string().nullable().default(null),
    /** градиентная заливка того же псевдоэлемента (фон + blur + маска на одном элементе) */
    gradient: GradientSchema.nullable().default(null),
    /** маска на слой */
    mask: GradientSchema.nullable().default(null),
    /** область слоя внутри блока, % от блока */
    rect: BlurRectSchema.default({ x: 0, y: 0, w: 100, h: 100 }),
});
export type BlurLayer = z.infer<typeof BlurLayerSchema>;

/**
 * Плоский blur старого формата (до слоёв): {enabled, radius, background,
 * gradient, mask, rect} — заворачивается в layers[0] всегда, независимо от
 * enabled (при включении тумблера слой уже готов). Старые сессии (в т.ч.
 * из прежнего KV-хранилища), пресеты и share-хэши остаются валидными.
 */
const FLAT_BLUR_KEYS = ['radius', 'background', 'gradient', 'mask', 'rect'] as const;

export const BlurSpecSchema = z.preprocess(
    (raw) => {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const obj = raw as Record<string, unknown>;
        if (obj.layers !== undefined) return obj;
        if (!FLAT_BLUR_KEYS.some((k) => obj[k] !== undefined)) return obj;
        const layer: Record<string, unknown> = { id: uid(), visible: true };
        for (const k of FLAT_BLUR_KEYS) {
            if (obj[k] !== undefined) layer[k] = obj[k];
        }
        return { ...obj, layers: [layer] };
    },
    z.object({
        enabled: z.boolean(),
        /** до двух слоёв backdrop-blur; 3+ — ошибка валидации */
        layers: z.array(BlurLayerSchema).max(2),
        /** подложка затемнения под blur; .default() — старые стейты без поля остаются валидными */
        underlay: BlurUnderlaySchema.default({
            enabled: false,
            rect: { x: 0, y: 0, w: 100, h: 100 },
            color: null,
            gradient: null,
        }),
    })
);
export type BlurSpec = z.infer<typeof BlurSpecSchema>;

export const ClipTextSpecSchema = z.object({
    enabled: z.boolean(),
    text: z.string(),
    gradient: GradientSchema,
});
export type ClipTextSpec = z.infer<typeof ClipTextSpecSchema>;

/** Сравнение с макетом-референсом (этап perfect pixel). */
export const CompareSpecSchema = z.object({
    refImage: z.string().nullable(),
    mode: z.enum(['off', 'opacity', 'difference', 'gray', 'split', 'analysis']),
    opacity: z.number(),
    /** px-смещение референса относительно позиции «на блоке» */
    x: z.number(),
    y: z.number(),
    /** масштаб референса от центра блока (1 = размер блока) */
    scale: z.number(),
    /** % ширины/высоты блока, где стоит разделитель режима «split» */
    splitPos: z.number().min(0).max(100),
    /** ось разделителя: vertical — линия двигается влево/вправо, horizontal — вниз/вверх */
    splitDir: z.enum(['vertical', 'horizontal']).default('vertical'),
    /** допуск попиксельного сравнения в режиме «analysis» (0..255) */
    tolerance: z.number().min(0).max(255).default(10),
});
export type CompareSpec = z.infer<typeof CompareSpecSchema>;

export const StageSpecSchema = z.object({
    bg: z.enum(['checker', 'solid', 'image']),
    color: z.string(),
    /** dataURL фоновой картинки стейджа (режим bg='image'); .default() — старые стейты без поля остаются валидными */
    image: z.string().nullable().default(null),
    /** px-смещение картинки на стейдже */
    x: z.number().default(0),
    y: z.number().default(0),
    /** % масштаб картинки от натурального размера */
    scale: z.number().default(100),
    /**
     * Блок изолирован (backdrop root: isolation: isolate на блоке в превью и
     * экспорте). В реальном браузере родитель с isolation клипает сэмпл блюра —
     * backdrop-filter блюрит только содержимое блока; канва анализа при
     * isolated=true за краем блока сэмплирует копии краевых пикселей
     * (clamp-to-edge), а не прозрачность. .default() — бэк-компат.
     */
    isolated: z.boolean().default(true),
});
export type StageSpec = z.infer<typeof StageSpecSchema>;

/** Пересчёт величин кропа лаборатории в величины макета (B6). */
export const ExportSpecSchema = z.object({
    /** экспорт-масштаб кадров (2x → css px = px лабы / scale) */
    scale: z.number().default(2),
    /** px на 1rem в макете */
    remBase: z.number().default(10),
    /** ширина дизайн-макета, px (для «% макета») */
    designWidth: z.number().default(1440),
});
export type ExportSpec = z.infer<typeof ExportSpecSchema>;

/** Точка профиля расхождения вдоль оси активного градиента. */
export const AnalysisAxisPointSchema = z.object({
    /** % вдоль оси */
    pos: z.number(),
    /** [r, g, b, a] референса */
    ref: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    /** [r, g, b, a] текущего блока */
    got: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    /** величина расхождения в этой точке (0..255) */
    err: z.number(),
});
export type AnalysisAxisPoint = z.infer<typeof AnalysisAxisPointSchema>;

/** «Ступень» референса — резкая смена уровня вдоль оси. */
export const AnalysisTransitionSchema = z.object({
    /** % вдоль оси */
    pos: z.number(),
    /** уровень после ступени (0..255) */
    level: z.number(),
});
export type AnalysisTransition = z.infer<typeof AnalysisTransitionSchema>;

/** Предлагаемый стоп по ступеням референса. */
export const AnalysisSuggestedStopSchema = z.object({
    /** % вдоль оси */
    pos: z.number(),
    /** '#rrggbb' — для цветовых таргетов */
    color: z.string().optional(),
    /** 0..1 — для масковых таргетов */
    alpha: z.number().optional(),
});
export type AnalysisSuggestedStop = z.infer<typeof AnalysisSuggestedStopSchema>;

/**
 * Классификация точки остатка: кромка оси/rect, зона blur, уровень.
 * `approx` — колонковый профиль: позиции residual (ось градиента) и ступени
 * (ось X) живут в разных системах координат, классификация приблизительна.
 */
export const AnalysisResidualSchema = z.object({
    /** % вдоль оси */
    pos: z.number(),
    /** величина расхождения (0..255) */
    err: z.number(),
    kind: z.enum(['edge', 'blur', 'level', 'approx']),
});
export type AnalysisResidual = z.infer<typeof AnalysisResidualSchema>;

/** Результат diff-анализа блока против референса (Perfect Pixel). */
export const AnalysisSchema = z.object({
    /** % пикселей с err < tolerance */
    matchPercent: z.number(),
    /** matchPercent, ограниченный зоной эффекта (zone) */
    zoneMatchPercent: z.number(),
    /** true — зона целиком в клипнутом углу (учтённых пикселей в зоне нет) и zoneMatchPercent = глобальному matchPercent */
    zoneFallback: z.boolean().optional(),
    maxError: z.number(),
    tolerance: z.number(),
    /** таргет, для которого считался анализ (ключ API: base / layer:N / blockMask / …) */
    target: z.string(),
    /** режим профиля: 'axis' — вдоль оси градиента, 'columns' — P60 яркости по оси X, 'rays' — медиана: 16 лучей из центра (radial) или 8 параллельных линий вдоль оси (linear) */
    profile: z.enum(['axis', 'columns', 'rays']),
    /** пространство координат оси: блок или rect-область эффекта (blur/underlay/слой) */
    axisSpace: z.enum(['block', 'blur.rect', 'underlay.rect', 'layer.rect']),
    /** зона эффекта, % от блока (для blur-таргетов — blur.rect, для underlay — его rect, для layer — rect слоя) */
    zone: BlurRectSchema,
    axis: z.array(AnalysisAxisPointSchema),
    transitions: z.array(AnalysisTransitionSchema),
    suggestedStops: z.array(AnalysisSuggestedStopSchema),
    /** значимые остатки (err > tolerance) с классификацией */
    residuals: z.array(AnalysisResidualSchema),
    /** человеческая сводка «что править в первую очередь» */
    verdict: z.string(),
    /**
     * «Движение к точке» (методика v3): подсказка следующего шага по фактам
     * анализа + журнала. Считает приложение (computeHint) и отдаёт с анализом;
     * агенту — готовый переход фазы, юзеру — строка внизу панели анализа.
     */
    hint: z.string().optional(),
    /**
     * Подбор двух блюров по референсу (analysis.blurFit): сначала верхняя
     * граница 1-го блюра, ниже — граница 2-го, затем линейность затухания и
     * разница радиусов. null — референса нет либо блюр в нём не найден.
     * Считает src/lib/blurFit.ts; prod-сервер хранит анализ как есть.
     */
    blurFit: z.lazy(() => BlurFitSchema.nullable()).optional(),
    /** Date.now() на момент расчёта */
    updatedAt: z.number(),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

/**
 * Затухание одного блюра из анализа референса: три точки на оси маски
 * (0 = начало оси, при angle 180 — верх блока), у каждой позиция и
 * прозрачность. Дефолт-структура «4 зоны» (0 → 0.5 → 1) — частный случай:
 * прозрачность подгоняется по макету, как и позиции.
 */
export const BlurFitLayerSchema = z.object({
    /** верхняя граница блюра: конец плато, начало рампы (позиция 1-й точки) */
    start: z.number(),
    /** середина рампы (позиция 2-й точки) */
    mid: z.number(),
    /** конец рампы, дальше α постоянна (позиция 3-й точки) */
    end: z.number(),
    /** linear — рампа прямая (середина на хорде); ease-in — медленный старт (первый отрезок мельче); ease-out — быстрый старт */
    linearity: z.enum(['linear', 'ease-in', 'ease-out']),
    /** смещение середины от геометрической середины рампы, доли её длины (−0.5..0.5); линейной рампе — 0 */
    skew: z.number(),
    /**
     * точки затухания: позиции — % вдоль оси (совпадают с start/mid/end),
     * прозрачность 0..1. Маска слоя — чёрные стопы: (0, α первой точки) →
     * точки → (100, α последней). Отсутствует в анализах, сохранённых до
     * подгонки прозрачности: их точки восстанавливает fitLayerPoints.
     */
    points: z
        .array(
            z.object({
                pos: z.number(),
                alpha: z.number(),
            })
        )
        .min(1)
        .optional(),
    /** радиус, px блока (CSS blur()) */
    radius: z.number(),
});
export type BlurFitLayer = z.infer<typeof BlurFitLayerSchema>;

/** Точки затухания слоя из анализа: points; анализ старого формата (без points) — стандарт «4 зоны», α 0 / 0.5 / 1. */
export function fitLayerPoints(l: BlurFitLayer): { pos: number; alpha: number }[] {
    return l.points ?? [
        { pos: l.start, alpha: 0 },
        { pos: l.mid, alpha: 0.5 },
        { pos: l.end, alpha: 1 },
    ];
}

/** Результат подбора двух блюров: границы → прозрачность → радиусы. */
export const BlurFitSchema = z.object({
    /** ось анализа, deg (CSS-угол маски слоя 0: 180 = сверху вниз) */
    angle: z.number(),
    /** блюры в порядке оси: layers[0] — граница выше, layers[1] — ниже; один элемент — второй блюр не найден */
    layers: z.array(BlurFitLayerSchema).max(2),
    /** во сколько раз радиус верхнего больше нижнего (layers[1].radius / layers[0].radius); null — один блюр */
    radiusRatio: z.number().nullable(),
    /** доля изменения референса, объяснённая моделью двух блюров, 0..1 */
    confidence: z.number(),
    /** человеческая сводка: границы, линейность, радиусы */
    verdict: z.string(),
});
export type BlurFit = z.infer<typeof BlurFitSchema>;

/**
 * Маркер вместо анализа (POST/GET /api/__analysis): полный расчёт невозможен.
 * `gradientMissing` — у таргета нет градиента (слой за диапазоном, blurMask без
 * маски, плоский цвет у blurBg/underlay); `blocked` — анализ не считался,
 * потому что нет референса (агентский `?target=` при пустом compare.refImage).
 * Refine: без хотя бы одного маркерного поля объект не маркер — иначе полный
 * анализ без обязательных полей прошёл бы сюда за счёт strip неизвестных ключей.
 */
export const AnalysisMarkerSchema = z
    .object({
        target: z.string(),
        gradientMissing: z.boolean().optional(),
        blocked: z.enum(['no-reference']).optional(),
    })
    .refine((m) => m.gradientMissing !== undefined || m.blocked !== undefined, {
        message: 'маркер должен содержать gradientMissing или blocked',
    });
export type AnalysisMarker = z.infer<typeof AnalysisMarkerSchema>;

/** Тело POST /api/__analysis: сброс кэша, полный анализ или маркер. */
export const AnalysisPostSchema = z.union([
    z.object({ cleared: z.literal(true) }),
    AnalysisSchema,
    AnalysisMarkerSchema,
]);
export type AnalysisPost = z.infer<typeof AnalysisPostSchema>;

/** Фаза методики подгонки v2 (GET /api/methodology). */
export const MethodologyPhaseSchema = z.object({
    id: z.enum(['F0', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6']),
    title: z.string(),
    actions: z.array(z.string()),
    /** выход из фазы, включая запрет возврата к зафиксированным ручкам */
    exit: z.string(),
});
export type MethodologyPhase = z.infer<typeof MethodologyPhaseSchema>;

/**
 * Методика подбора двух блюров — исполняемая процедура из одного места
 * (src/lib/methodology.ts): фазы + инварианты + тот же текст одним блоком.
 * Отдают dev-middleware (v3 — из модуля) и прод api/methodology (снимок
 * lab-sync/methodology.json: пока он не обновлён — v2, поэтому схема
 * принимает обе версии).
 */
export const MethodologySchema = z.object({
    version: z.literal([2, 3]),
    phases: z.array(MethodologyPhaseSchema),
    invariants: z.array(z.string()),
    /** та же процедура одним текстовым блоком (зеркало раздела API.md) */
    text: z.string(),
});
export type Methodology = z.infer<typeof MethodologySchema>;

/** Предупреждение борт-контроля старта (GET /api/warnings). */
export const WarningSchema = z.object({
    code: z.string(),
    severity: z.enum(['warn', 'info']),
    message: z.string(),
    /** готовое исправление полей блока — агент применяет сам через PUT /api/state */
    fix: z
        .object({
            w: z.number().optional(),
            h: z.number().optional(),
        })
        .optional(),
});
export type Warning = z.infer<typeof WarningSchema>;

/** Тело POST /api/__warnings: предупреждения есть или явно сброшены. */
export const WarningsPayloadSchema = z.union([
    z.object({ cleared: z.literal(true) }),
    z.object({ warnings: z.array(WarningSchema).min(1) }),
]);
export type WarningsPayload = z.infer<typeof WarningsPayloadSchema>;

/** Метрики анализа на момент итерации (запись журнала, GET /api/journal). */
export const JournalMetricsSchema = z.object({
    zoneMatch: z.number(),
    maxErr: z.number(),
    verdict: z.string(),
});
export type JournalMetrics = z.infer<typeof JournalMetricsSchema>;

/**
 * Запись журнала итераций: ts + изменённые пути (dot-notation, глубина ≤ 3,
 * максимум 20) + метрики анализа «до» правки; `after` заполняется следующим
 * анализом (вторым сообщением POST /api/__journal {id, after}).
 */
export const JournalEntrySchema = z.object({
    id: z.number(),
    ts: z.number(),
    fields: z.array(z.string()),
    before: JournalMetricsSchema.nullable(),
    after: JournalMetricsSchema.nullable(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

/** Тело POST /api/__journal: новая запись (start) или дозаполнение after (finish). */
export const JournalPostSchema = z.union([
    z.object({
        ts: z.number(),
        fields: z.array(z.string()).min(1),
        before: JournalMetricsSchema.nullable().optional(),
    }),
    z.object({
        id: z.number(),
        after: JournalMetricsSchema,
    }),
]);
export type JournalPost = z.infer<typeof JournalPostSchema>;

/**
 * Поле авто-перебора /api/sweep: путь числового листа стейта (dot-notation).
 * Белый список семейств: радиусы `blur.radius` (алиас слоя 0) /
 * `blur.layers[i].radius` (i 0..1) · углы `blur.gradient.angle` (алиас слоя
 * 0) / `blur.layers[i].gradient.angle` / `mask.gradient.angle` · альфа стопов
 * `stops[i].alpha` градиентов `base.gradient` / `mask.gradient` /
 * `blur.gradient` (алиас слоя 0) / `blur.layers[i].gradient` /
 * `blur.underlay.gradient` · прозрачность слоёв `layers[i].opacity`.
 * Индекс — скобками (`stops[2]`, каноническая форма для агента) или точкой
 * (`stops.2` — формат журнала). Плоские `blur.X`-пути нормализуются в
 * `blur.layers.0.X` резолвером (src/lib/sweepPath.ts). Путь вне списка /
 * не числовой лист на конце → POST /api/sweep 400; существование пути в
 * текущем стейте проверяет резолвер на исполнении — отсутствующий путь =
 * aborted.
 */
const SWEEP_IDX = String.raw`(?:\[\d+\]|\.\d+)`;
/** blur-слой: `blur.layers[i]` (i 0..1, скобки/точка) или плоский алиас слоя 0 (`blur`). */
const SWEEP_BLUR_LAYER = '(?:blur\\.layers(?:\\[[01]\\]|\\.[01])|blur)';
const SWEEP_GRAD_ALPHA = `(?:${SWEEP_BLUR_LAYER}\\.gradient|blur\\.underlay\\.gradient|mask\\.gradient|base\\.gradient)`;
const SWEEP_GRAD_ANGLE = `(?:${SWEEP_BLUR_LAYER}\\.gradient|mask\\.gradient)`;
export const SWEEP_FIELD_RE = new RegExp(
    `^(?:${SWEEP_BLUR_LAYER}\\.radius|layers${SWEEP_IDX}\\.opacity|${SWEEP_GRAD_ALPHA}\\.stops${SWEEP_IDX}\\.alpha|${SWEEP_GRAD_ANGLE}\\.angle)$`
);
export const SweepFieldSchema = z.string().regex(SWEEP_FIELD_RE, {
    message:
        'field — путь числового листа: blur.radius | blur.layers[i].radius | (blur|blur.layers[i]|mask).gradient.angle | (base|mask|blur|blur.layers[i]|blur.underlay).gradient.stops[i].alpha | layers[i].opacity',
});
export type SweepField = z.infer<typeof SweepFieldSchema>;

/** Тело POST /api/sweep: заявка агента на авто-перебор значения одной командой. */
export const SweepReqSchema = z.object({
    field: SweepFieldSchema,
    from: z.number(),
    to: z.number(),
    steps: z.number().int().min(2).max(12),
});
export type SweepReq = z.infer<typeof SweepReqSchema>;

/** Заявка sweep, доставляемая приложению (SSE sweep-request в dev, поле sweepRequest полла в прод). */
export type SweepRequest = { id: string; req: SweepReq };

/** Точка sweep-таблицы: значение поля + метрики пересчитанного анализа. */
export const SweepPointSchema = z.object({
    value: z.number(),
    zoneMatchPercent: z.number(),
    maxError: z.number(),
});
export type SweepPoint = z.infer<typeof SweepPointSchema>;

/**
 * Тело POST /api/__sweep: результат исполнения заявки приложением — таблица
 * точек и/или abort (стейт изменился не транзиентным путём: юзер/агент
 * вмешались). Refine: хотя бы одно из results/aborted.
 */
export const SweepResultSchema = z
    .object({
        id: z.string().min(1),
        results: z.array(SweepPointSchema).optional(),
        aborted: z.string().optional(),
    })
    .refine((r) => r.results !== undefined || r.aborted !== undefined, {
        message: 'результат sweep должен содержать results или aborted',
    });
export type SweepResult = z.infer<typeof SweepResultSchema>;

/**
 * Сообщение агента юзеру (POST /api/notify): короткий статус по завершении
 * значимого шага или всей подгонки — не чат. На проде живёт в слоте сессии
 * (одно последнее, новое перезаписывает старое) и раздаётся поллом
 * GET /api/state?since=; в dev не хранится — SSE-событие notify → тост.
 * Клиент показывает тост «Агент: <text>» только если ts новее последнего
 * показанного (повторные доставки молча пропускаются).
 */
export const NotifySchema = z.object({
    text: z.string().min(1).max(200),
    ts: z.number(),
});
export type Notify = z.infer<typeof NotifySchema>;

/** UI анимации — следующий этап. */
const AnimSpecSchema = z.object({
    enabled: z.boolean(),
    /** ms, длительность transition маски from -> to */
    duration: z.number(),
    from: GradientSchema,
    to: GradientSchema,
});
export type AnimSpec = z.infer<typeof AnimSpecSchema>;

export const BlockStateSchema = z.object({
    /** px размер блока */
    w: z.number(),
    h: z.number(),
    /** px позиция левого верхнего угла на стейдже */
    x: z.number(),
    y: z.number(),
    /** px border-radius */
    radius: z.number(),
    base: BaseSpecSchema,
    layers: z.array(BgLayerSchema),
    mask: MaskSpecSchema,
    blur: BlurSpecSchema,
    blockBlend: BlendModeSchema,
    clipText: ClipTextSpecSchema,
    anim: AnimSpecSchema,
    compare: CompareSpecSchema,
    stage: StageSpecSchema,
    /** пересчёт кроп → макет; .default() — старые стейты без поля остаются валидными */
    export: ExportSpecSchema.default({ scale: 2, remBase: 10, designWidth: 1440 }),
});
export type BlockState = z.infer<typeof BlockStateSchema>;

export const GradientTargetSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('base') }),
    z.object({ kind: z.literal('layer'), index: z.number() }),
    z.object({ kind: z.literal('mask') }),
    /** слой 0 — канонический таргет без суффикса (back-compat ключей API) */
    z.object({ kind: z.literal('blurMask'), layer: z.number().default(0) }),
    z.object({ kind: z.literal('blurBg'), layer: z.number().default(0) }),
    z.object({ kind: z.literal('underlay') }),
    z.object({ kind: z.literal('clipText') }),
    z.object({ kind: z.literal('animFrom') }),
    z.object({ kind: z.literal('animTo') }),
]);
export type GradientTarget = z.infer<typeof GradientTargetSchema>;

export function defaultLinearGradient(angle = 180, stops?: Stop[]): LinearGradient {
    return {
        type: 'linear',
        angle,
        repeating: false,
        stops: stops ?? [
            { id: uid(), pos: 0, color: '#ffffff', alpha: 0 },
            { id: uid(), pos: 100, color: '#000000', alpha: 0.6 },
        ],
    };
}

export function defaultRadialGradient(stops?: Stop[]): RadialGradient {
    return {
        type: 'radial',
        cx: 50,
        cy: 50,
        shape: 'ellipse',
        size: 'farthest-side',
        rx: 50,
        ry: 50,
        repeating: false,
        stops: stops ?? defaultLinearGradient().stops,
    };
}

/**
 * Маска стандартного затухания — 4 зоны по оси angle (CSS-угол, 180 = сверху
 * вниз): плато 0 → рампа до 0.5 → рампа до 1 → плато 1. Пять стопов:
 * α0@0 · α0@start · α0.5@mid · α1@end · α1@100; цвет чёрный, работает альфа.
 */
export function fadeMask(angle: number, start: number, mid: number, end: number): LinearGradient {
    const fade = (pos: number, alpha: number): Stop => ({ id: uid(), pos, color: '#000000', alpha });
    return {
        type: 'linear',
        angle,
        repeating: false,
        stops: [
            fade(0, 0),
            fade(start, 0),
            fade(mid, 0.5),
            fade(end, 1),
            fade(100, 1),
        ],
    };
}

/**
 * Слой blur стандарта «два блюра»: весь блок, без заливки, маска — 4 зоны
 * (fadeMask, сверху вниз). index 0 — нижний (::before): радиус 6 px,
 * затухание 40 → 55 → 70%. index 1 — верхний (::after): радиус 20 px,
 * накладывается на половину затухания нижнего — 55 → 70 → 85%.
 */
export function defaultBlurLayer(index = 0): BlurLayer {
    return {
        id: uid(),
        visible: true,
        radius: index === 0 ? 6 : 20,
        background: null,
        gradient: null,
        mask:
            index === 0
                ? fadeMask(180, 40, 55, 70)
                : fadeMask(180, 55, 70, 85),
        rect: { x: 0, y: 0, w: 100, h: 100 },
    };
}

export function defaultBlockState(): BlockState {
    return {
        w: 360,
        h: 480,
        x: 120,
        y: 96,
        radius: 24,
        base: {
            kind: 'color',
            color: '#101010',
            // вуаль выключена по умолчанию (α0): включается подъёмом альф
            gradient: defaultLinearGradient(180, [
                { id: uid(), pos: 0, color: '#101010', alpha: 0 },
                { id: uid(), pos: 100, color: '#101010', alpha: 0 },
            ]),
            image: null,
            fit: 'cover',
            posX: 50,
            posY: 50,
        },
        // чистый холст: ни одного демо-слоя — юзер добавляет слои сам
        layers: [],
        mask: { enabled: false, gradient: defaultLinearGradient() },
        // стартовый пример — стандарт «два блюра»: нижний ::before (6 px) и
        // верхний ::after (20 px), оба с маской из 4 зон; картинку грузит юзер
        blur: {
            enabled: true,
            layers: [defaultBlurLayer(0), defaultBlurLayer(1)],
            underlay: {
                enabled: false,
                rect: { x: 0, y: 0, w: 100, h: 100 },
                color: null,
                gradient: null,
            },
        },
        blockBlend: 'normal',
        clipText: {
            enabled: false,
            text: 'Gradient',
            gradient: {
                type: 'linear',
                angle: 90,
                repeating: false,
                stops: [
                    { id: uid(), pos: 0, color: '#7c6cff', alpha: 1 },
                    { id: uid(), pos: 100, color: '#ff5e8a', alpha: 1 },
                ],
            },
        },
        anim: {
            enabled: false,
            duration: 400,
            from: defaultLinearGradient(),
            to: defaultLinearGradient(0),
        },
        compare: {
            refImage: null,
            mode: 'off',
            opacity: 0.5,
            x: 0,
            y: 0,
            scale: 1,
            splitPos: 50,
            splitDir: 'vertical',
            tolerance: 10,
        },
        stage: {
            bg: 'checker',
            color: '#141416',
            image: null,
            x: 0,
            y: 0,
            scale: 100,
            isolated: true,
        },
        export: { scale: 2, remBase: 10, designWidth: 1440 },
    };
}
