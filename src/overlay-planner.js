// Pure overlay planner: composes new mod releases over an existing on-goggles tinkerglass
// installation without modifying or dropping existing third-party / core / legacy mods.
import {
  MAX_FILES,
  MAX_PATH,
  RAM_BYTES_LIMIT,
  checkCompatibility,
  isSafePath,
  sha256Hex,
} from "./release-parser.js";

export const INDEX_FORMAT = 1;
export const MENU_LIMIT = 32;
export const RAM_INSTALL_MAX_BYTES = Math.floor(RAM_BYTES_LIMIT / 3);

const CORE_PRELOAD_ORDER = ["core/display/display.so", "core/menu/menu.so"];

export function dirName(id) {
  return id.startsWith("core.") ? id.slice(5) : id;
}

export function modRoot(id) {
  return id.startsWith("core.") ? "core" : `mods/${id}`;
}

export function preloadPath(id) {
  return id.startsWith("core.") ? `core/${dirName(id)}.so` : `mods/${id}/${id}.so`;
}

export function parseIndex(text) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  let header = false;
  let version = "";
  let id = "";
  let sdk = "";
  let bootRc = "";
  const files = [];
  const fileMap = new Map();
  const preloads = [];
  const mods = [];
  const dirs = [];

  for (const line of lines) {
    if (!line) continue;
    const fields = line.split(" ");
    if (!header) {
      if (line !== `tinkerglass-index ${INDEX_FORMAT}`) {
        throw new Error(`Неподдерживаемый формат индекса tinkerglass: ${line}`);
      }
      header = true;
      continue;
    }
    const tag = fields[0];
    if (tag === "version" && fields.length === 2 && !version) {
      version = fields[1];
    } else if (tag === "id" && fields.length === 2 && !id) {
      id = fields[1];
    } else if (tag === "sdk" && fields.length === 2 && !sdk) {
      sdk = fields[1];
    } else if (tag === "file" && fields.length === 6) {
      const [, path, mode, label, sha256, sizeStr] = fields;
      if (
        !isSafePath(path) ||
        fileMap.has(path) ||
        !/^[0-9a-f]{64}$/.test(sha256) ||
        !/^\d+$/.test(sizeStr)
      ) {
        throw new Error(`Некорректная строка файла в index: ${path}`);
      }
      const entry = { path, mode, label, sha256, size: Number(sizeStr) };
      files.push(entry);
      fileMap.set(path, entry);
    } else if (tag === "preload" && fields.length === 2) {
      preloads.push(fields[1]);
    } else if (tag === "mod" && fields.length === 4) {
      mods.push({ id: fields[1], version: fields[2], kind: fields[3] });
    } else if (tag === "dir" && fields.length === 2) {
      dirs.push(fields[1]);
    } else if ((tag === "boot_rc" || tag === "rc") && fields.length === 2 && !bootRc) {
      bootRc = fields[1];
    } else {
      throw new Error(`Неизвестная запись в index: ${line}`);
    }
  }

  if (!header || !version || !id || !sdk) {
    throw new Error("Повреждённый index установленной версии tinkerglass");
  }
  if (!fileMap.has("bin/tgd") || !fileMap.has("lib/loader.so")) {
    throw new Error("В index отсутствуют базовые файлы runtime tinkerglass");
  }
  return { version, id, sdk, files, fileMap, preloads, mods, dirs, bootRc };
}

export function menuRowsForManifest(manifest) {
  const clean = (s) => String(s ?? "").replace(/[\t\r\n]/g, " ").trim();
  const root = modRoot(manifest.id);
  return (manifest.menu ?? []).map((e, i) => {
    const prio = e.priority ?? 500;
    const cols = [
      `${manifest.id}.${i}`,
      String(prio),
      clean(e.label),
      clean(e.subtitle ?? ""),
      e.icon ? `${root}/${e.icon}` : "",
      `${root}/bin/${e.run}`,
      (e.args ?? []).join(" "),
      ...(e.kind ? [e.kind, e.state ?? ""] : []),
    ];
    return { prio, line: cols.join("\t") };
  });
}

export function mergeMenu(existingMenuText, newManifests, replacedIds) {
  const rows = [];
  for (const rawLine of existingMenuText.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    const cols = line.split("\t");
    if (cols.length < 7) continue;
    const entryId = cols[0];
    const dot = entryId.lastIndexOf(".");
    const modId = dot > 0 ? entryId.slice(0, dot) : entryId;
    if (replacedIds.has(modId)) continue;
    const prio = Number.parseInt(cols[1], 10);
    rows.push({ prio: Number.isFinite(prio) ? prio : 500, line });
  }
  for (const manifest of newManifests) {
    rows.push(...menuRowsForManifest(manifest));
  }
  if (rows.length > MENU_LIMIT) {
    throw new Error(`Превышен лимит пунктов меню (${rows.length} из ${MENU_LIMIT})`);
  }
  rows.sort((a, b) => a.prio - b.prio);
  return rows.length ? `${rows.map((r) => r.line).join("\n")}\n` : "";
}

export function settingsLinesForManifest(manifest) {
  const clean = (v) => String(v ?? "").replace(/[\t\r\n]/g, " ");
  const id = manifest.id;
  const fields = Object.entries(manifest.config ?? {});
  const h = manifest.home;
  const entries = (manifest.menu ?? [])
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.kind !== "hidden")
    .sort((a, b) => (a.e.priority ?? 500) - (b.e.priority ?? 500));

  if (!fields.length && !h && !entries.length) return [];

  const lines = [["mod", id, clean(manifest.name)].join("\t")];
  if (h) {
    const firstEntry = (manifest.menu ?? []).find((e) => e.kind !== "hidden");
    lines.push(
      [
        "home",
        id,
        String(h.order ?? 500),
        h.glyph ?? "",
        h.status ?? "status",
        clean(firstEntry?.label ?? manifest.name),
        h.idle ?? "",
        h.hint ?? "",
      ].join("\t"),
    );
    if (h.card) lines.push(["card", id].join("\t"));
    if (h.footer) lines.push(["footer", id, h.footer].join("\t"));
    if (h.pills) lines.push(["pills", id, h.pills.join("|")].join("\t"));
    for (const l of h.logs ?? []) lines.push(["log", id, l.label, l.file].join("\t"));
    if (manifest.page?.status) {
      lines.push(["page", id, clean(manifest.page.idle ?? ""), clean(manifest.page.hint ?? "")].join("\t"));
    }
  }
  for (const { e, i } of entries) {
    lines.push(["open", id, `${id}.${i}`, clean(e.page_label ?? e.label)].join("\t"));
  }
  for (const [k, f] of fields) {
    if (f.type === "bool") lines.push(["bool", id, k, f.default ? "1" : "0", f.label].join("\t"));
    else if (f.type === "enum") lines.push(["enum", id, k, String(f.default), f.label, (f.options ?? []).join("|")].join("\t"));
    else if (f.type === "string") lines.push(["string", id, k, clean(f.default), clean(f.label)].join("\t"));
    else {
      lines.push(
        [
          "int",
          id,
          k,
          String(f.default),
          f.label,
          [f.min ?? 0, f.max ?? 100, f.step ?? 1, ...(f.unit ? [f.unit] : [])].join("|"),
        ].join("\t"),
      );
    }
    if (f.live) lines.push(["live", id, k].join("\t"));
    if (f.secret) lines.push(["secret", id, k].join("\t"));
    for (const [ref, want] of Object.entries(f.when ?? {})) {
      const vals = [want]
        .flat()
        .map((v) => (typeof v === "boolean" ? (v ? "1" : "0") : String(v)))
        .join("|");
      lines.push(["when", id, k, ref, vals].join("\t"));
    }
  }
  return lines;
}

export function mergeSettings(existingSettingsText, newManifests, replacedIds) {
  const keptLines = [];
  let sawHeader = false;
  for (const rawLine of existingSettingsText.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    const cols = line.split("\t");
    if (cols[0] === "tinkerglass-settings") {
      if (!sawHeader) {
        keptLines.push(line);
        sawHeader = true;
      }
      continue;
    }
    if (cols.length >= 2 && replacedIds.has(cols[1])) continue;
    keptLines.push(line);
  }
  if (!sawHeader) keptLines.unshift("tinkerglass-settings\t1");
  for (const manifest of newManifests) {
    keptLines.push(...settingsLinesForManifest(manifest));
  }
  return `${keptLines.join("\n")}\n`;
}

export function buildReleaseMetadataBytes(release, identity) {
  const payload = {
    schema: 1,
    source: identity.source,
    tag: identity.tag,
    releaseId: identity.releaseId,
    assetId: identity.assetId,
    sha256: identity.sha256,
    mod: release.meta,
  };
  return new TextEncoder().encode(`${JSON.stringify(payload)}\n`);
}

function modIdFromPreload(path) {
  const m = /^mods\/([a-z][a-z0-9_]{1,31})\/([a-z][a-z0-9_]{1,31})\.so$/.exec(path);
  return m && m[1] === m[2] ? m[1] : null;
}

export async function buildOverlayPlan({
  currentIndexText,
  currentMenuText,
  currentSettingsText,
  newItems,
  firmwareVersion,
  target = "ram",
}) {
  if (!newItems?.length) throw new Error("Не выбраны моды для установки");

  const idx = parseIndex(currentIndexText);
  const replacedIds = new Set();
  const seenNewIds = new Set();

  for (const item of newItems) {
    const id = item.release.manifest.id;
    if (id.startsWith("core.")) throw new Error(`Нельзя перезаписать системный модуль ${id}`);
    if (seenNewIds.has(id)) throw new Error(`Дубликат мода в плане установки: ${id}`);
    seenNewIds.add(id);
    replacedIds.add(id);
  }

  const allModsMap = new Map();
  const keptMods = [];
  for (const mod of idx.mods) {
    if (replacedIds.has(mod.id)) continue;
    allModsMap.set(mod.id, mod.version);
    keptMods.push(mod);
  }
  for (const item of newItems) {
    const m = item.release.manifest;
    allModsMap.set(m.id, m.version);
  }

  for (const item of newItems) {
    checkCompatibility({
      release: item.release,
      deviceSdk: idx.sdk,
      firmwareVersion,
      allModsMap,
    });
  }

  const keptFiles = [];
  for (const f of idx.files) {
    if (f.path === "menu" || f.path === "settings") continue;
    const isReplacedModFile = [...replacedIds].some((id) => f.path.startsWith(`mods/${id}/`));
    if (isReplacedModFile) continue;
    keptFiles.push(f);
  }

  const uploadFiles = [];
  const addedFileEntries = [];
  const enc = new TextEncoder();

  for (const item of newItems) {
    const { release, identity } = item;
    const m = release.manifest;

    for (const f of release.meta.files) {
      const data = release.files.get(f.path);
      if (!data) throw new Error(`Отсутствуют байты файла ${f.path}`);
      uploadFiles.push({ path: f.path, data, mode: f.mode, label: f.label });
      addedFileEntries.push({ path: f.path, mode: f.mode, label: f.label, sha256: f.sha256, size: f.size });
    }

    for (const pf of release.meta.panel?.files ?? []) {
      const data = release.panel.get(pf.path);
      if (!data) throw new Error(`Отсутствуют байты файла панели ${pf.path}`);
      const devPath = `mods/${m.id}/panel/${pf.path}`;
      uploadFiles.push({ path: devPath, data, mode: "0644", label: "file" });
      addedFileEntries.push({ path: devPath, mode: "0644", label: "file", sha256: pf.sha256, size: pf.size });
    }

    const relBytes = buildReleaseMetadataBytes(release, identity);
    const relPath = `mods/${m.id}/release.json`;
    const relEntry = {
      path: relPath,
      mode: "0644",
      label: "file",
      sha256: await sha256Hex(relBytes),
      size: relBytes.length,
    };
    uploadFiles.push({ ...relEntry, data: relBytes });
    addedFileEntries.push(relEntry);
  }

  const newManifests = newItems.map((i) => i.release.manifest);
  const mergedMenu = enc.encode(mergeMenu(currentMenuText, newManifests, replacedIds));
  const mergedSettings = enc.encode(mergeSettings(currentSettingsText, newManifests, replacedIds));

  const menuEntry = {
    path: "menu",
    mode: "0644",
    label: "file",
    sha256: await sha256Hex(mergedMenu),
    size: mergedMenu.length,
  };
  const settingsEntry = {
    path: "settings",
    mode: "0644",
    label: "file",
    sha256: await sha256Hex(mergedSettings),
    size: mergedSettings.length,
  };
  uploadFiles.push({ ...menuEntry, data: mergedMenu }, { ...settingsEntry, data: mergedSettings });

  const allFiles = [...keptFiles, ...addedFileEntries, menuEntry, settingsEntry];
  if (allFiles.length > MAX_FILES) {
    throw new Error(`Превышен лимит файлов на очках (${allFiles.length} из ${MAX_FILES})`);
  }
  for (const f of allFiles) {
    if (f.path.length > MAX_PATH) throw new Error(`Путь превышает лимит длины: ${f.path}`);
  }
  allFiles.sort((a, b) => a.path.localeCompare(b.path));

  const idSeed = enc.encode(allFiles.map((f) => `${f.path} ${f.sha256}\n`).join(""));
  const id = (await sha256Hex(idSeed)).slice(0, 8);
  const dir = `v${idx.version}-${id}`;

  const corePreloads = [];
  const otherModPreloads = [];
  for (const p of idx.preloads) {
    if (p === "lib/loader.so") continue;
    const modId = modIdFromPreload(p);
    if (modId) {
      if (!replacedIds.has(modId)) otherModPreloads.push(p);
    } else {
      corePreloads.push(p);
    }
  }
  corePreloads.sort((a, b) => {
    const ai = CORE_PRELOAD_ORDER.indexOf(a);
    const bi = CORE_PRELOAD_ORDER.indexOf(b);
    if (ai >= 0 || bi >= 0) return (ai < 0 ? 100 : ai) - (bi < 0 ? 100 : bi);
    return 0;
  });
  for (const item of newItems) {
    const m = item.release.manifest;
    if (m.build?.preload) otherModPreloads.push(preloadPath(m.id));
  }
  const preloads = ["lib/loader.so", ...corePreloads, ...otherModPreloads];

  const finalMods = [
    ...keptMods,
    ...newItems.map((i) => ({ id: i.release.manifest.id, version: i.release.manifest.version, kind: "mod" })),
  ];
  const dirSet = new Set(idx.dirs.filter((d) => !replacedIds.has(d)));
  for (const m of finalMods) dirSet.add(dirName(m.id));

  const indexLines = [
    `tinkerglass-index ${INDEX_FORMAT}`,
    `version ${idx.version}`,
    `id ${id}`,
    `sdk ${idx.sdk}`,
    ...allFiles.map((f) => `file ${f.path} ${f.mode} ${f.label} ${f.sha256} ${f.size}`),
    ...preloads.map((p) => `preload ${p}`),
    ...finalMods.map((m) => `mod ${m.id} ${m.version} ${m.kind}`),
    ...[...dirSet].map((d) => `dir ${d}`),
    ...(idx.bootRc ? [`boot_rc ${idx.bootRc}`] : []),
  ];

  const totalBytes = allFiles.reduce((sum, f) => sum + f.size, 0);
  const fitsRam = totalBytes <= RAM_INSTALL_MAX_BYTES;
  if (target === "ram" && !fitsRam) {
    throw new Error(
      `Размер сборки (${Math.round(totalBytes / 1024)} КБ) превышает лимит RAM-режима (${Math.round(RAM_INSTALL_MAX_BYTES / 1024)} КБ).`,
    );
  }

  const prevById = new Map(idx.mods.map((m) => [m.id, m]));
  const changes = newItems.map((item) => {
    const m = item.release.manifest;
    const prev = prevById.get(m.id);
    return {
      id: m.id,
      name: m.name,
      action: prev ? "replace" : "add",
      fromVersion: prev?.version ?? null,
      toVersion: m.version,
      capabilities: m.capabilities ?? [],
    };
  });

  return {
    version: idx.version,
    id,
    dir,
    sdk: idx.sdk,
    indexText: `${indexLines.join("\n")}\n`,
    keptFiles,
    uploadFiles,
    keptMods: keptMods.filter((m) => m.kind !== "core"),
    coreMods: keptMods.filter((m) => m.kind === "core"),
    changes,
    totalBytes,
    ramLimitBytes: RAM_INSTALL_MAX_BYTES,
    fitsRam,
  };
}
