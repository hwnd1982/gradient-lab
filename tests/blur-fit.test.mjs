/**
 * Юнит-тесты ядра подбора двух блюров (src/lib/blurFit.ts,
 * fitProgressiveBlur) на синтетических кадрах без канваса: резкий кадр →
 * модель двух блюров с известными границами/радиусами (+ затемнение и шум) →
 * ядро возвращает те же границы, линейность и радиусы. Порядок оценки —
 * сверху вниз: граница 1-го (начало расхождения), его радиус по чистой
 * полосе, ниже граница 2-го и его радиус, затем линейность затухания.
 * Размытие — сепарабельный гауссиан σ = r: параметр CSS blur(r) — стандартное
 * отклонение (замер по канвасу Chromium: σ ≈ 1.05–1.1·r), не половина его.
 * Импорт TS — jiti (см. tests/run.mjs).
 */
import { createJiti } from 'jiti';

const ROOT = new URL('..', import.meta.url).pathname;
const jiti = createJiti(import.meta.url);
const { fitProgressiveBlur, FIT_RADII } = await jiti.import(`${ROOT}src/lib/blurFit.ts`);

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
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// детерминированный шум
let seed = 12345;
const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
};

const PAD = Math.ceil(FIT_RADII[FIT_RADII.length - 1] * 1.5) + 3;

function frame(w, h) {
    return { w, h, data: new Float32Array(w * h) };
}

// гауссиан σ = r (смысл CSS blur(r)), сепарабельно, clamp-to-edge по границам кадра
function blurJs(radius, src) {
    if (radius <= 0) return src;
    const { w, h } = src;
    const sigma = radius;
    const rad = Math.max(1, Math.ceil(sigma * 3));
    const kernel = new Float64Array(rad * 2 + 1);
    let ks = 0;
    for (let i = -rad; i <= rad; i++) {
        const v = Math.exp(-(i * i) / (2 * sigma * sigma));
        kernel[i + rad] = v;
        ks += v;
    }
    for (let i = 0; i < kernel.length; i++) kernel[i] /= ks;
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let k = -rad; k <= rad; k++) {
                const xx = Math.min(w - 1, Math.max(0, x + k));
                acc += src.data[y * w + xx] * kernel[k + rad];
            }
            tmp[y * w + x] = acc;
        }
    }
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let k = -rad; k <= rad; k++) {
                const yy = Math.min(h - 1, Math.max(0, y + k));
                acc += tmp[yy * w + x] * kernel[k + rad];
            }
            out[y * w + x] = acc;
        }
    }
    return { w, h, data: out };
}

// прозрачность слоя в позиции pos: кусочно-линейно через три точки
// (a, α1) → (b, α2) → (c, α3); α по умолчанию — дефолт «4 зоны» 0 / 0.5 / 1
function fade(pos, l) {
    const al = l.alphas ?? [0, 0.5, 1];
    if (pos <= l.a) return al[0];
    if (pos >= l.c) return al[2];
    if (pos <= l.b) return l.b === l.a ? al[1] : al[0] + (al[1] - al[0]) * ((pos - l.a) / (l.b - l.a));
    return l.c === l.b ? al[2] : al[1] + (al[2] - al[1]) * ((pos - l.b) / (l.c - l.b));
}

// фото-подобная текстура: пятна разных масштабов + лёгкое зерно. Белый шум не
// годится: для него «размытое − резкое» почти одинаково у любого радиуса.
function makeTexture(W, H) {
    const blobs = Array.from({ length: 300 }, () => ({
        x: rnd() * W,
        y: rnd() * H,
        s: 1.5 + rnd() * rnd() * 22,
        a: rnd() - 0.5,
    }));
    const t = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            let v = 128;
            for (const b of blobs) {
                const dx = x - b.x;
                const dy = y - b.y;
                const q = (dx * dx + dy * dy) / (2 * b.s * b.s);
                if (q < 9) v += b.a * 70 * Math.exp(-q);
            }
            t[y * W + x] = Math.min(255, Math.max(0, v + (rnd() - 0.5) * 4));
        }
    }
    return t;
}

/**
 * Синтетический кейс: текстурный кадр W×H, референс — модель двух блюров
 * (::after размывает готовый ::before: z = x2 + m1·x3) + затемнение (линейный
 * сдвиг bias + «гейн» — умножение) + шум.
 */
function makeCase({ W = 160, H = 200, layers, darken = 24, noise = 1.2, gain = 0 }) {
    const tex = makeTexture(W, H);
    const sharp = frame(W + PAD * 2, H + PAD * 2);
    const { w, h, data } = sharp;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const bx = Math.min(W - 1, Math.max(0, x - PAD));
            const by = Math.min(H - 1, Math.max(0, y - PAD));
            data[y * w + x] = tex[by * W + bx];
        }
    }
    const ref = frame(W, H);
    const rvalid = new Uint8Array(W * H).fill(1);
    if (layers.length === 0) {
        for (let i = 0; i < W * H; i++) {
            ref.data[i] = sharp.data[(Math.floor(i / W) + PAD) * w + (i % W) + PAD];
        }
    } else {
        const [l1, l2] = layers;
        const B1 = blurJs(l1.r, sharp);
        const B2 = l2 ? blurJs(l2.r, sharp) : sharp;
        const B12 = l2 ? blurJs(l2.r, B1) : B1;
        for (let y = 0; y < H; y++) {
            const pos = (y / (H - 1)) * 100;
            const m1 = fade(pos, l1);
            const m2 = l2 ? fade(pos, l2) : 0;
            const bias = (darken * pos) / 100;
            for (let x = 0; x < W; x++) {
                const pi = (y + PAD) * w + x + PAD;
                const s = sharp.data[pi];
                const x1 = B1.data[pi] - s;
                const x2 = B2.data[pi] - s;
                const x3 = B12.data[pi] - B1.data[pi];
                ref.data[y * W + x] =
                    (1 - (gain * pos) / 100) * (s + m1 * x1 + m2 * (x2 + m1 * x3)) -
                    bias +
                    (rnd() - 0.5) * 2 * noise;
            }
        }
    }
    return {
        input: { sharp, ref, valid: rvalid, pad: PAD, scale: 1, angle: 180 },
        deps: { candidates: FIT_RADII, blur: blurJs },
    };
}

function run(name, opts, expect) {
    const c = makeCase(opts);
    const fit = fitProgressiveBlur(c.input, c.deps);
    if (expect.null === true) {
        check(`${name}: блюра нет → null`, fit === null, fit?.verdict ?? '');
        return;
    }
    check(`${name}: анализ вернул результат`, fit !== null);
    if (fit === null) return;
    check(`${name}: число слоёв ${fit.layers.length}`, fit.layers.length === expect.layers, `ожидалось ${expect.layers} → ${fit.verdict}`);
    // точки — та же структура, что границы: по три, позиции = start / mid / end
    check(
        `${name}: точки start/mid/end с прозрачностью`,
        fit.layers.every(
            (l) =>
                (l.points ?? []).length === 3 &&
                l.points[0].pos === l.start &&
                l.points[1].pos === l.mid &&
                l.points[2].pos === l.end &&
                l.points.every((p) => p.alpha >= 0 && p.alpha <= 1)
        ),
        fit.verdict
    );
    // прозрачность точек — из макета (expect.alphas[i][k]; undefined — не проверять)
    if (expect.alphas !== undefined) {
        fit.layers.forEach((l, i) => {
            (expect.alphas[i] ?? []).forEach((a, k) => {
                if (a === undefined) return;
                const p = l.points[k];
                check(`${name}: блюр ${i + 1} точка ${k + 1} прозрачность ${p.alpha}`, near(p.alpha, a, 0.06), `ожидалось ~${a}`);
            });
        });
    }
    fit.layers.forEach((l, i) => {
        const e = expect.zones[i];
        if (!e) return;
        const n = `${name}: блюр ${i + 1}`;
        check(`${n} граница ${l.start}%`, near(l.start, e[0], 3), `ожидалось ~${e[0]}`);
        check(`${n} середина ${l.mid}%`, near(l.mid, e[1], 4), `ожидалось ~${e[1]}`);
        check(`${n} полный ${l.end}%`, near(l.end, e[2], 3.5), `ожидалось ~${e[2]}`);
        check(`${n} линейность ${l.linearity}`, l.linearity === expect.linear[i], `ожидалось ${expect.linear[i]}`);
    });
    expect.radius.forEach((r, i) => {
        check(`${name}: блюр ${i + 1} радиус ${fit.layers[i].radius}px`, near(fit.layers[i].radius, r, 1.5), `ожидалось ~${r}`);
    });
    if (expect.ratio !== undefined) {
        check(
            `${name}: соотношение радиусов ${fit.radiusRatio}`,
            fit.radiusRatio !== null && near(fit.radiusRatio, expect.ratio, expect.ratio * 0.25),
            `ожидалось ~${expect.ratio}`
        );
    }
    check(`${name}: точность ${fit.confidence}`, fit.confidence >= 0.8);
}

const lin = (a, c) => [a, (a + c) / 2, c];

run(
    'стандарт: 6px 40–70 + 20px 55–85',
    { layers: [{ r: 6, a: 40, b: 55, c: 70 }, { r: 20, a: 55, b: 70, c: 85 }] },
    {
        layers: 2,
        zones: [lin(40, 70), lin(55, 85)],
        radius: [6, 20],
        linear: ['linear', 'linear'],
        ratio: 20 / 6,
        alphas: [
            [0, 0.5, 1],
            [0, 0.5, 1],
        ],
    }
);
run(
    'прозрачность по макету: нижний 0.1 → 0.4 → 0.75, верхний 0 → 0.6 → 0.9',
    {
        layers: [
            { r: 6, a: 40, b: 55, c: 70, alphas: [0.1, 0.4, 0.75] },
            { r: 20, a: 55, b: 70, c: 85, alphas: [0, 0.6, 0.9] },
        ],
    },
    {
        layers: 2,
        zones: [lin(40, 70), lin(55, 85)],
        radius: [6, 20],
        // верхний 0 → 0.6 → 0.9 на равных отрезках — излом: первый отрезок вдвое круче
        linear: ['linear', 'ease-out'],
        ratio: 20 / 6,
        alphas: [
            [0.1, 0.4, 0.75],
            [0, 0.6, 0.9],
        ],
    }
);
run(
    'блюр постоянной прозрачности 0.6 (6px, без затухания)',
    { layers: [{ r: 6, a: 0, b: 0, c: 0, alphas: [0.6, 0.6, 0.6] }] },
    { layers: 1, zones: [[0, 0, 0]], radius: [6], linear: ['linear'], alphas: [[undefined, undefined, 0.6]] }
);
run(
    'нижний с быстрым стартом (40 → 46 → 70)',
    { layers: [{ r: 6, a: 40, b: 46, c: 70 }, { r: 20, a: 55, b: 70, c: 85 }] },
    { layers: 2, zones: [[40, 46, 70], lin(55, 85)], radius: [6, 20], linear: ['ease-out', 'linear'], ratio: 20 / 6 }
);
run(
    'верхний с медленным стартом (55 → 76 → 85)',
    { layers: [{ r: 6, a: 40, b: 55, c: 70 }, { r: 20, a: 55, b: 76, c: 85 }] },
    { layers: 2, zones: [lin(40, 70), [55, 76, 85]], radius: [6, 20], linear: ['linear', 'ease-in'], ratio: 20 / 6 }
);
run(
    'затемнение-гейн 45% книзу',
    { gain: 0.45, layers: [{ r: 6, a: 40, b: 55, c: 70 }, { r: 20, a: 55, b: 70, c: 85 }] },
    { layers: 2, zones: [lin(40, 70), lin(55, 85)], radius: [6, 20], linear: ['linear', 'linear'], ratio: 20 / 6 }
);
run(
    'один блюр 14px (30–70)',
    { layers: [{ r: 14, a: 30, b: 50, c: 70 }] },
    { layers: 1, zones: [lin(30, 70)], radius: [14], linear: ['linear'] }
);
run('блюра нет (шум)', { layers: [], darken: 0 }, { null: true });
