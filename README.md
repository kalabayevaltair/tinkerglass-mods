# tinkerglass-mods

Веб-каталог и безопасный WebUSB-установщик модов для **DJI Goggles 3** (`zv902`) поверх уже установленной платформы [`tinkerglass`](https://github.com/tinkerglass-org/tinkerglass).

**Живой сайт:** <https://kalabayevaltair.github.io/tinkerglass-mods/>

## Моды в каталоге

- **[`tinkerglass-mod-analog`](https://github.com/kalabayevaltair/tinkerglass-mod-analog)** — форк Field Toolkit: 5.8 ГГц анализатор спектра (48 каналов), Auto-Find VTX, Drone Finder с A2/A3-стрелками и пищалкой-парктроником, Pack Counter, оценка дистанции и график RSSI.
- **[`tinkerglass-mod-bfconfig`](https://github.com/kalabayevaltair/tinkerglass-mod-bfconfig)** — нативный Betaflight MSP-конфигуратор по USB-C OTG (телеметрия, VTX, Rates, PID, Battery, калибровка акселерометра, EEPROM/DFU с блокировкой записи при арминге).
- **[`tinkerglass-mod-snow`](https://github.com/kalabayevaltair/tinkerglass-mod-snow)** — 30 fps оверлей (Snow / Xmas / Rain / Confetti) с прямым патчингом кадрового буфера и опциональным IMU-трекингом головы (`core.hub`).
- **[`tinkerglass-mod-lookup`](https://github.com/kalabayevaltair/tinkerglass-mod-lookup)** — ультралёгкое IMU-напоминание поднять голову (`Look Up`, 100 Гц `core.hub`, янтарная подсветка края, прицел горизонта и опциональный сигнал `BuzzerManager`, `gfx0.zones`).
- **[`tinkerglass-mod-flightdeck`](https://github.com/kalabayevaltair/tinkerglass-mod-flightdeck)** — верхний `gfx0` Health Bar (`BAT`/`TMP`/`CPU`/`DVR`/`FLT`), Pre-Flight чеклист в 1 клик, read-only `moov`-проверенный DVR Quick Tag (`tags.tsv`) и Post-Flight Stats Card (`REC -> IDLE` / `More`, опциональный `postflight.tsv`, `gfx0.zones`, без `libm`).

## Как устроен безопасный WebUSB-установщик

1. Проверяет, что на очках уже установлен `tinkerglass` (`v0.4.0+`, `index_format: 1`). Если нет — перенаправляет на `https://tinkerglass.org/app`.
2. Скачивает выбранные релизные архивы `tinkerglass-mod.zip` по CORS с `https://api.tinkerglass.org`, проверяет SHA-256 архива, распаковывает и валидирует контрольные суммы каждого файла, SDK, прошивку (`zv902` `1.0.1600`), `requires` и `conflicts`.
3. Читает текущие `index`, `menu` и `settings` прямо с очков по WebADB и собирает обновлённое дерево, **сохраняя все остальные установленные моды** (marketplace, локальные и legacy).
4. Копирует сохранённые файлы на очках, загружает только новые/обновлённые файлы и запускает штатный `tgd commit`:
   - **RAM (`--ram`)**: монтирует `tmpfs` поверх `/vendor/tinkerglass` (раздел `/vendor` не трогается, откат по перезагрузке или кнопкой «Выйти из RAM»).
   - **Постоянно (`/vendor`)**: при активном RAM сначала вызывает `tgd leave-ram`, затем атомарно коммитит, проверяет возврат `/vendor` в `read-only`, запускает сессию, ждёт 35-секундный health-check и выполняет `tgd settle` (или автоматический `tgd revert` при сбое).

## Как добавить новый мод

Отредактируйте [`public/mods.json`](public/mods.json), добавив новый объект в массив:

```json
{
  "id": "my_mod",
  "name": "My Mod",
  "repo": "kalabayevaltair/tinkerglass-mod-my_mod",
  "branch": "main",
  "maturity": "alpha",
  "tagline": "Краткое описание в одну строку",
  "summary": "Подробное описание мода",
  "highlights": ["Фича 1", "Фича 2"],
  "tags": ["Tag1", "Tag2"],
  "replacesNote": null,
  "safetyNote": "Alpha · примечание по безопасности",
  "screenshots": [
    { "path": "screenshots/preview.png", "caption": "Подпись" }
  ],
  "fallback": {
    "tag": "v0.1.0",
    "version": "0.1.0",
    "publishedAt": "2026-12-20T00:00:00Z",
    "sha256": "<64-hex-sha256>",
    "size": 123456,
    "assetName": "tinkerglass-mod.zip",
    "releaseUrl": "https://github.com/kalabayevaltair/tinkerglass-mod-my_mod/releases/tag/v0.1.0",
    "downloadUrl": "https://github.com/kalabayevaltair/tinkerglass-mod-my_mod/releases/download/v0.1.0/tinkerglass-mod.zip"
  }
}
```

После пуша в `main` GitHub Actions автоматически соберёт, протестирует и опубликует обновлённый сайт на GitHub Pages.

## Локальная сборка и тесты

Требуется Node.js 22+ и `pnpm`:

```sh
pnpm install
pnpm test
pnpm run build
```

Локальный предпросмотр статического каталога `public/`:

```sh
npx serve public
# или python3 -m http.server --directory public 4173
```

## Лицензия

[AGPL-3.0-or-later](LICENSE)
