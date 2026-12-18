// Standalone tinkerglass-mod.zip archive parser, SHA-256 verifier, and SemVer compatibility gate.
// Matches tinkerglass host/core/src/mod/{release,manifest}.ts and contract/release.schema.json.
import { strFromU8, unzipSync } from "fflate";
import { lte, major, satisfies, valid, validRange } from "semver";
import { PLATFORM_ID } from "./duml.js";

export const RAM_BYTES_LIMIT = 33_554_432;
export const MAX_FILES = 512;
export const MAX_PATH = 200;

export async function sha256Hex(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isSafePath(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= MAX_PATH &&
    /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}

export function firmwareSemver(version) {
  return String(version)
    .split(".")
    .map((part) => String(Number(part)))
    .join(".");
}

export function sdkCompatible(releaseSdk, deviceSdk) {
  return (
    valid(releaseSdk) === releaseSdk &&
    valid(deviceSdk) === deviceSdk &&
    major(releaseSdk) === major(deviceSdk) &&
    lte(releaseSdk, deviceSdk)
  );
}

export function supportsFirmware(manifest, firmwareVersion, platform = PLATFORM_ID) {
  if (manifest.schema !== 3) return true;
  if (!manifest.platforms || !Object.hasOwn(manifest.platforms, platform)) return false;
  if (!firmwareVersion) return false;
  return satisfies(firmwareSemver(firmwareVersion), manifest.platforms[platform]);
}

function validateFileEntry(item, { requireModeLabel = true } = {}) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Некорректная запись файла в release.json");
  }
  if (
    !isSafePath(item.path) ||
    typeof item.size !== "number" ||
    !Number.isSafeInteger(item.size) ||
    item.size < 0 ||
    typeof item.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.sha256)
  ) {
    throw new Error(`Некорректные метаданные файла ${String(item.path ?? "?")}`);
  }
  if (requireModeLabel) {
    const validPair =
      (item.mode === "0755" && item.label === "exec") ||
      (item.mode === "0644" && (item.label === "lib" || item.label === "file"));
    if (!validPair) {
      throw new Error(`Недопустимые mode/label для ${item.path}`);
    }
  }
  return item;
}

export async function parseModReleaseZip(zipBytes, expectedSha256 = null, expectedTag = null) {
  if (!(zipBytes instanceof Uint8Array)) throw new Error("Архив должен быть Uint8Array");
  if (zipBytes.length === 0 || zipBytes.length > RAM_BYTES_LIMIT) {
    throw new Error("Размер архива мода превышает допустимый лимит");
  }
  const archiveSha256 = await sha256Hex(zipBytes);
  if (expectedSha256 && archiveSha256 !== expectedSha256.toLowerCase()) {
    throw new Error(`SHA-256 архива не совпадает (ожидался ${expectedSha256.slice(0, 12)}, получен ${archiveSha256.slice(0, 12)})`);
  }

  let raw;
  try {
    raw = unzipSync(zipBytes);
  } catch {
    throw new Error("Повреждённый ZIP-архив мода");
  }

  const names = Object.keys(raw).filter((name) => !name.endsWith("/"));
  if (names.length > MAX_FILES) throw new Error("Архив содержит слишком много файлов");

  let unpackedTotal = 0;
  for (const name of names) {
    if (!isSafePath(name)) throw new Error(`Недопустимый путь в архиве: ${name}`);
    unpackedTotal += raw[name].length;
    if (unpackedTotal > RAM_BYTES_LIMIT) throw new Error("Распакованный архив превышает лимит памяти");
  }

  if (!raw["release.json"]) throw new Error("В архиве отсутствует release.json");
  let meta;
  try {
    meta = JSON.parse(strFromU8(raw["release.json"]));
  } catch {
    throw new Error("Невалидный JSON в release.json");
  }

  if (!meta || typeof meta !== "object" || meta.schema !== 1) {
    throw new Error("Неподдерживаемая схема release.json (требуется schema: 1)");
  }
  if (typeof meta.sdk !== "string" || valid(meta.sdk) !== meta.sdk) {
    throw new Error(`Некорректная версия SDK в release.json: ${String(meta.sdk)}`);
  }
  const manifest = meta.manifest;
  if (!manifest || typeof manifest !== "object" || manifest.schema !== 3) {
    throw new Error("Мод должен использовать manifest schema: 3");
  }
  if (typeof manifest.id !== "string" || !/^[a-z][a-z0-9_]{1,31}$/.test(manifest.id)) {
    throw new Error(`Недопустимый ID мода: ${String(manifest.id)}`);
  }
  if (typeof manifest.version !== "string" || !/^\d/.test(manifest.version) || !valid(manifest.version)) {
    throw new Error(`Некорректная SemVer-версия мода: ${String(manifest.version)}`);
  }
  if (typeof manifest.sdk !== "string" || !validRange(manifest.sdk)) {
    throw new Error(`Некорректный диапазон SDK в mod.json: ${String(manifest.sdk)}`);
  }
  if (!manifest.platforms || typeof manifest.platforms !== "object" || !Object.keys(manifest.platforms).length) {
    throw new Error("В mod.json отсутствует поле platforms");
  }
  if (expectedTag !== null && expectedTag !== manifest.version && expectedTag !== `v${manifest.version}`) {
    throw new Error(`Тег релиза (${expectedTag}) не совпадает с версией в mod.json (${manifest.version})`);
  }
  if (!Array.isArray(meta.files)) throw new Error("release.json: отсутствует список files");
  if (Boolean(manifest.web?.panel) !== (meta.panel !== undefined)) {
    throw new Error("release.json: несоответствие секции web.panel");
  }

  const root = `mods/${manifest.id}/`;
  const files = new Map();
  const entries = [];
  const seen = new Set();

  for (const rawItem of meta.files) {
    const file = validateFileEntry(rawItem, { requireModeLabel: true });
    if (seen.has(file.path) || !file.path.startsWith(root)) {
      throw new Error(`Недопустимый путь файла мода: ${file.path}`);
    }
    seen.add(file.path);
    const rel = file.path.slice(root.length);
    const isPreload = rel === `${manifest.id}.so` && Boolean(manifest.build?.preload);
    const isBin = rel.startsWith("bin/") && Boolean(manifest.build?.bins && Object.hasOwn(manifest.build.bins, rel.slice(4)));
    const isAsset =
      rel.startsWith("assets/") &&
      (Boolean(manifest.assets?.length) || Boolean(manifest.build?.images && Object.hasOwn(manifest.build.images, rel.slice(7))));
    if (
      !(isPreload || isBin || isAsset) ||
      file.mode !== (isBin ? "0755" : "0644") ||
      file.label !== (isBin ? "exec" : isPreload ? "lib" : "file")
    ) {
      throw new Error(`Несовместимые права или расположение файла ${file.path}`);
    }
    const data = raw[`files/${file.path}`];
    if (!data || data.length !== file.size || (await sha256Hex(data)) !== file.sha256) {
      throw new Error(`Ошибка контрольной суммы файла ${file.path}`);
    }
    files.set(file.path, data);
    entries.push({ path: file.path, sha256: file.sha256, size: file.size, mode: file.mode, label: file.label });
  }

  if (manifest.build?.preload && !seen.has(`${root}${manifest.id}.so`)) {
    throw new Error(`Отсутствует preload-библиотека ${manifest.id}.so`);
  }
  for (const bin of Object.keys(manifest.build?.bins ?? {})) {
    if (!seen.has(`${root}bin/${bin}`)) {
      throw new Error(`Отсутствует бинарник ${bin}`);
    }
  }

  const panel = new Map();
  let panelMeta;
  if (meta.panel !== undefined) {
    if (!meta.panel || typeof meta.panel !== "object" || typeof meta.panel.entry !== "string" || !Array.isArray(meta.panel.files)) {
      throw new Error("Некорректные метаданные panel в release.json");
    }
    const panelEntries = [];
    for (const rawPanelItem of meta.panel.files) {
      const pf = validateFileEntry(rawPanelItem, { requireModeLabel: false });
      if (panel.has(pf.path)) throw new Error(`Дубликат файла панели: ${pf.path}`);
      const data = raw[`panel/${pf.path}`];
      if (!data || data.length !== pf.size || (await sha256Hex(data)) !== pf.sha256) {
        throw new Error(`Ошибка контрольной суммы файла панели ${pf.path}`);
      }
      panel.set(pf.path, data);
      panelEntries.push({ path: pf.path, size: pf.size, sha256: pf.sha256 });
    }
    if (!panel.has(meta.panel.entry)) throw new Error("Отсутствует entry-файл веб-панели");
    panelMeta = { entry: meta.panel.entry, files: panelEntries };
  }

  const expectedArchiveEntries = new Set([
    "release.json",
    ...entries.map((f) => `files/${f.path}`),
    ...[...panel.keys()].map((p) => `panel/${p}`),
    ...(manifest.images ?? []).map((p) => `images/${p}`),
  ]);
  for (const name of names) {
    if (!expectedArchiveEntries.has(name)) {
      throw new Error(`Неожиданный файл в архиве: ${name}`);
    }
  }

  return {
    sha256: archiveSha256,
    meta: {
      schema: 1,
      sdk: meta.sdk,
      manifest,
      files: entries,
      ...(panelMeta ? { panel: panelMeta } : {}),
    },
    manifest,
    files,
    panel,
  };
}

export function checkCompatibility({ release, deviceSdk, firmwareVersion, allModsMap }) {
  const m = release.manifest;
  if (!sdkCompatible(release.meta.sdk, deviceSdk)) {
    throw new Error(
      `Мод «${m.name}» собран под SDK ${release.meta.sdk}, несовместимым с SDK очков (${deviceSdk}). Обновите tinkerglass на очках.`,
    );
  }
  if (!satisfies(deviceSdk, m.sdk)) {
    throw new Error(
      `Мод «${m.name}» требует SDK ${m.sdk}, но на очках установлен SDK ${deviceSdk}.`,
    );
  }
  if (!firmwareVersion) {
    throw new Error(`Не удалось определить версию прошивки очков для проверки совместимости «${m.name}».`);
  }
  if (!supportsFirmware(m, firmwareVersion, PLATFORM_ID)) {
    const supported = Object.entries(m.platforms)
      .map(([p, r]) => `${p} ${r}`)
      .join(", ");
    throw new Error(`Мод «${m.name}» несовместим с прошивкой ${firmwareVersion} (поддерживается: ${supported}).`);
  }
  for (const [reqId, reqRange] of Object.entries(m.requires ?? {})) {
    const ver = allModsMap.get(reqId);
    if (!ver) {
      throw new Error(`Мод «${m.name}» требует установленный модуль ${reqId} (${reqRange}).`);
    }
    if (!valid(ver) || !satisfies(ver, reqRange)) {
      throw new Error(`Мод «${m.name}» требует ${reqId} ${reqRange}, но установлена версия ${ver}.`);
    }
  }
  for (const [confId, confRange] of Object.entries(m.conflicts ?? {})) {
    const ver = allModsMap.get(confId);
    if (!ver) continue;
    if (valid(ver) && satisfies(ver, confRange)) {
      throw new Error(`Мод «${m.name}» конфликтует с установленным ${confId} (${ver}).`);
    }
  }
}
