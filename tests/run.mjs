/**
 * Раннер тестов без зависимостей: каждый tests/*.test.mjs исполняется как
 * ESM-модуль (сторона эффектов), экспортирует live-binding счётчики
 * {total, failed}. Раннер суммирует и ставит exitCode.
 *
 * Импорт TS-модулей — через jiti (уже в дереве: транзитивная зависимость
 * vite@8 для загрузки vite.config.ts; тесты импортируют .ts-расширения
 * напрямую, а внутри src/ — extensionless-импорты, нативный strip-types их
 * не резолвит). jiti-мок-подход: global.fetch подменяется на in-memory
 * Map (мок хранилища сервера).
 */
import { pathToFileURL } from 'node:url';

const FILES = [
    './lab-sync-api.test.mjs',
    './assets.test.mjs',
    './sync-gate.test.mjs',
    './analysis.test.mjs',
    './sweep-path.test.mjs',
    './gray-compare.test.mjs',
    './blur-layers.test.mjs',
    './blur-fade.test.mjs',
    './blur-fit.test.mjs',
];

let total = 0;
let failed = 0;
for (const file of FILES) {
    const url = pathToFileURL(new URL(file, import.meta.url).pathname).href;
    const m = await import(url);
    total += m.total ?? 0;
    failed += m.failed ?? 0;
}

console.log(
    `\n${total - failed}/${total} проверок прошли${failed > 0 ? `, УПАЛО: ${failed}` : ''}`
);
if (failed > 0 || total === 0) process.exitCode = 1;
