import { useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { useLabStore } from '../store';
import type { CompareSpec } from '../types';
import { EyedropperIcon, EyeIcon, EyeOffIcon, MoveIcon } from './icons';
import { NumberField } from './ui/NumberField';
import { SegmentedControl } from './ui/SegmentedControl';
import { UnitSlider } from './ui/UnitSlider';

function loadRefImage(file: File | undefined, onload: (dataUrl: string) => void): void {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => onload(String(reader.result));
    reader.readAsDataURL(file);
}

/** Секция «Сравнение с макетом»: референс, режимы, оффсет/масштаб. Анализ — отдельная всегда-видимая панель (AnalysisPanel). */
export function CompareSection() {
    const compare = useLabStore((s) => s.state.compare);
    const compareUI = useLabStore((s) => s.compareUI);
    const setCompareUI = useLabStore((s) => s.setCompareUI);
    const update = useLabStore((s) => s.update);
    const pushHistory = useLabStore((s) => s.pushHistory);
    const fileRef = useRef<HTMLInputElement>(null);
    const [dragOver, setDragOver] = useState(false);

    const patchCompare = (patch: Partial<CompareSpec>, transient = false) => {
        update(
            (d) => {
                Object.assign(d.compare, patch);
            },
            { transient }
        );
    };

    const setRefImage = (dataUrl: string) => {
        update((d) => {
            d.compare.refImage = dataUrl;
            // чтобы загруженный референс сразу был виден
            if (d.compare.mode === 'off') d.compare.mode = 'opacity';
        });
    };

    const onPickFile = (e: ChangeEvent<HTMLInputElement>) => {
        loadRefImage(e.target.files?.[0], setRefImage);
        e.target.value = '';
    };

    const onDrop = (e: DragEvent) => {
        e.preventDefault();
        setDragOver(false);
        loadRefImage(e.dataTransfer.files[0], setRefImage);
    };

    const removeRef = () => {
        update((d) => {
            d.compare.refImage = null;
        });
        setCompareUI({ dragRef: false, eyedropper: false });
    };

    const hasImage = compare.refImage !== null;
    // глаз — во всех режимах с референсом: и оверлей, и heat-карта анализа глохнут
    // при скрытом референсе, раньше в режиме «Анализ» вернуть показ было нечем;
    // двигать и пипетка — только у режимов с картинкой-оверлеем
    const hasMode = hasImage && compare.mode !== 'off';
    const hasRefOverlay =
        hasMode &&
        (compare.mode === 'opacity' ||
            compare.mode === 'difference' ||
            compare.mode === 'gray' ||
            compare.mode === 'split');

    const modeBtn = (active: boolean): string =>
        `flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
            active
                ? 'border-transparent bg-lab-accent text-white'
                : 'border-lab-border bg-lab-panel2 text-lab-muted hover:border-lab-accent hover:text-lab-text'
        }`;

    return (
        <div className="flex min-w-0 flex-col gap-3">
            <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={onPickFile}
            />
            {hasImage ? (
                <div className="mt-1 flex items-center gap-2">
                    <img
                        src={compare.refImage ?? undefined}
                        alt=""
                        className="h-10 w-14 shrink-0 rounded border border-lab-border object-cover"
                    />
                    <button
                        type="button"
                        className="min-w-0 flex-1 cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2 py-1.5 text-xs hover:border-lab-accent"
                        onClick={() => fileRef.current?.click()}
                    >
                        Заменить
                    </button>
                    <button
                        type="button"
                        title="Убрать референс"
                        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-lab-border bg-lab-panel2 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                        onClick={removeRef}
                    >
                        ×
                    </button>
                </div>
            ) : (
                <div
                    className={`flex cursor-pointer flex-col items-center gap-1 rounded-md border border-dashed px-3 py-4 text-center ${
                        dragOver
                            ? 'border-lab-accent text-lab-text'
                            : 'border-lab-border text-lab-muted hover:border-lab-accent'
                    }`}
                    onClick={() => fileRef.current?.click()}
                    onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={onDrop}
                >
                    <span className="text-xs">Перетащите скриншот макета</span>
                    <span className="text-[10px]">или кликните для выбора файла</span>
                </div>
            )}

            <SegmentedControl
                value={compare.mode}
                options={[
                    { value: 'off' as const, label: 'Выкл' },
                    { value: 'opacity' as const, label: 'Прозрачность' },
                    { value: 'difference' as const, label: 'Разница' },
                    {
                        value: 'gray' as const,
                        label: 'Серый',
                        title: 'совпадение = ровно серый; отклонение темнеет (чёрный ≈ половина диапазона), при большем расхождении снова светлеет; знак Δ не виден',
                    },
                    { value: 'split' as const, label: 'Разделить' },
                    { value: 'analysis' as const, label: 'Анализ' },
                ]}
                onChange={(v) => {
                    patchCompare({ mode: v });
                    // сменил режим — хочет его увидеть: показ включаем (глаз мог
                    // остаться выключенным с прошлого режима)
                    if (v !== 'off') setCompareUI({ visible: true });
                }}
            />

            {compare.mode === 'opacity' && (
                <UnitSlider
                    label="Непрозрачность"
                    value={compare.opacity}
                    min={0}
                    max={1}
                    step={0.01}
                    onChange={(v, continuous) => patchCompare({ opacity: v }, continuous === true)}
                    onGestureStart={pushHistory}
                />
            )}
            {compare.mode === 'split' && (
                <>
                    <SegmentedControl
                        value={compare.splitDir}
                        options={[
                            { value: 'vertical' as const, label: 'Вертикаль' },
                            { value: 'horizontal' as const, label: 'Горизонталь' },
                        ]}
                        onChange={(v) => patchCompare({ splitDir: v })}
                    />
                    <UnitSlider
                        label="Разделитель"
                        unit="%"
                        value={compare.splitPos}
                        min={0}
                        max={100}
                        step={1}
                        onChange={(v, continuous) =>
                            patchCompare({ splitPos: v }, continuous === true)
                        }
                        onGestureStart={pushHistory}
                    />
                </>
            )}

            {hasMode && (
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        title={
                            compareUI.visible
                                ? 'Скрыть референс (или удерживайте \\)'
                                : 'Показать референс'
                        }
                        className={modeBtn(compareUI.visible)}
                        onClick={() => setCompareUI({ visible: !compareUI.visible })}
                    >
                        {compareUI.visible ? <EyeIcon /> : <EyeOffIcon />}
                    </button>
                    {hasRefOverlay && (
                        <>
                            <button
                                type="button"
                                title="Перетаскивать референс мышью; клик мимо — выключить"
                                className={modeBtn(compareUI.dragRef)}
                                onClick={() => setCompareUI({ dragRef: !compareUI.dragRef })}
                            >
                                <MoveIcon />
                                Двигать
                            </button>
                            <button
                                type="button"
                                title="Пипетка: клик по референсу берёт цвет"
                                className={modeBtn(compareUI.eyedropper)}
                                onClick={() => setCompareUI({ eyedropper: !compareUI.eyedropper })}
                            >
                                <EyedropperIcon />
                                Пипетка
                            </button>
                        </>
                    )}
                </div>
            )}

            <div className="grid grid-cols-2 gap-2">
                <NumberField
                    label="Смещение X, px"
                    value={compare.x}
                    onChange={(v) => patchCompare({ x: v })}
                />
                <NumberField
                    label="Смещение Y, px"
                    value={compare.y}
                    onChange={(v) => patchCompare({ y: v })}
                />
            </div>
            <div className="grid grid-cols-[1fr_auto] items-end gap-2">
                <NumberField
                    label="Масштаб, %"
                    value={compare.scale * 100}
                    step={0.1}
                    min={5}
                    max={400}
                    onChange={(v) => patchCompare({ scale: v / 100 })}
                />
                <button
                    type="button"
                    title="Поставить референс ровно на блок (x=0, y=0, масштаб 100%)"
                    className="cursor-pointer rounded-md border border-lab-border bg-lab-panel2 px-2.5 py-1.5 text-xs text-lab-muted hover:border-lab-accent hover:text-lab-text"
                    onClick={() => patchCompare({ x: 0, y: 0, scale: 1 })}
                >
                    Подогнать под блок
                </button>
            </div>

            <p className="text-[10px] leading-relaxed text-lab-muted">
                Ctrl+V вставляет скриншот из буфера; удерживай \ для взгляда на блок
            </p>
        </div>
    );
}
