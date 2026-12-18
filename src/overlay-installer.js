// Safe WebUSB overlay installer for tinkerglass on DJI Goggles 3.
// Keeps /vendor untouched in RAM mode, preserves all other installed mods, and
// delegates atomic commit / settle / rollback to the goggles' own tgd binary.
import { shq, sleep } from "./webadb-client.js";
import { parseModReleaseZip, sha256Hex } from "./release-parser.js";
import { buildOverlayPlan } from "./overlay-planner.js";

export const MOD_PROXY_BASE = "https://api.tinkerglass.org";
const VENDOR_ROOT = "/vendor/tinkerglass";
const CURRENT_TGD = "/vendor/tinkerglass/current/bin/tgd";
const DATA_ROOT = "/data/tinkerglass";
const UPLOADS_DIR = "/data/tinkerglass/uploads";
const SESSION_DOMAIN = "u:r:dji_services:s0";
const HEALTH_CHECK_S = 35;

export class NotInstalledError extends Error {
  constructor() {
    super("На очках не найден установленный tinkerglass. Сначала установите базовую платформу на tinkerglass.org/app.");
    this.name = "NotInstalledError";
  }
}

async function retrying(dev, fn, tries = 5, log = () => {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      log(`Потеряна связь (${e instanceof Error ? e.message : String(e)}), переподключение…`);
      await sleep(1500);
      try { await dev.reconnect?.(); } catch { /* retry */ }
    }
  }
  throw last;
}

export async function tgd(dev, args, bin = CURRENT_TGD) {
  const r = await dev.sh(`${bin} ${args} 2>&1`);
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  const tail = args.startsWith("config") ? "" : r.out.trim().slice(-240);
  if (!line) {
    return { ok: false, error: `tgd ${args.split(" ")[0]}: нет ответа (${tail || `exit ${r.code}`})` };
  }
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, error: `tgd ${args.split(" ")[0]}: некорректный JSON (${line.length} Б)` };
  }
}

export async function tgdOk(dev, args, bin = CURRENT_TGD) {
  const r = await tgd(dev, args, bin);
  if (!r.ok) throw new Error(r.error || `tgd ${args.split(" ")[0]} вернул ошибку`);
  return r;
}

export async function getDeviceStatus(dev) {
  const marker = "TG_NO_TGD";
  const r = await dev.sh(`if [ -x ${shq(CURRENT_TGD)} ]; then ${CURRENT_TGD} status 2>&1; else echo ${marker}; fi`);
  if (r.out.includes(marker)) return null;
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (!line) throw new Error(`tgd status: нет ответа (${r.out.trim().slice(-200) || `exit ${r.code}`})`);
  const parsed = JSON.parse(line);
  if (!parsed.ok) throw new Error(parsed.error || "tgd status failed");
  return parsed;
}

function isHealthy(s) {
  return Boolean(s?.session?.running && /healthy=1/.test(s.session.info ?? ""));
}

function kv(line) {
  const out = {};
  for (const m of String(line ?? "").matchAll(/([a-z_]+)=(-?\d+)/g)) {
    out[m[1]] = Number(m[2]);
  }
  return out;
}

function isRunningEarly(s) {
  if (isHealthy(s)) return true;
  if (!s?.session?.running) return false;
  const info = kv(s.session.info);
  const h = kv(s.session.health);
  return info.ui > 0 && h.pid === info.ui && h.expected >= 0 && h.loaded === h.expected && (h.frames ?? 0) > 0;
}

function suspectFrom(s) {
  const m = String(s?.last_crash ?? "").match(/suspect=([A-Za-z0-9._-]+)/);
  return m && m[1] !== "unknown" ? m[1] : null;
}

function requirePermissive(dev) {
  if (dev.permissive !== false) return;
  throw new Error(
    `SELinux остался в режиме Enforcing (прошивка ${dev.firmware?.version ?? "неизвестна"}). ` +
    "Запись модов невозможна без известного адреса selinux_state.",
  );
}

export async function fetchModArchive({ repo, id, tag, sha256, log = () => {} }) {
  const [owner, repoName] = repo.split("/");
  if (!owner || !repoName) throw new Error(`Некорректный репозиторий мода: ${repo}`);
  const repoPath = `/repos/github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const archiveUrl = `${MOD_PROXY_BASE}${repoPath}/-/releases/${encodeURIComponent(tag)}/mods/${encodeURIComponent(id)}/variants/${sha256}/archive`;

  log(`Загрузка ${id} (${tag}) с api.tinkerglass.org…`);
  let resp = await fetch(archiveUrl, { mode: "cors", credentials: "omit", cache: "no-store" });
  if (resp.status === 404) {
    log(`Регистрация ${repo}@${tag} в кэше api.tinkerglass.org…`);
    const ann = await fetch(`${MOD_PROXY_BASE}${repoPath}/-/releases/${encodeURIComponent(tag)}`, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
    });
    if (!ann.ok) {
      throw new Error(`Не удалось получить ${id} (${tag}) из реестра модов (HTTP ${ann.status})`);
    }
    resp = await fetch(archiveUrl, { mode: "cors", credentials: "omit", cache: "no-store" });
  }
  if (!resp.ok) {
    throw new Error(`Ошибка загрузки архива ${id} (${tag}): HTTP ${resp.status}`);
  }

  const hdrTag = resp.headers.get("x-mod-tag");
  const hdrSha = resp.headers.get("x-mod-sha256");
  const hdrReleaseId = Number(resp.headers.get("x-mod-release-id"));
  const hdrAssetId = Number(resp.headers.get("x-mod-asset-id"));
  if (hdrTag !== tag || hdrSha !== sha256 || !Number.isSafeInteger(hdrReleaseId) || hdrReleaseId <= 0 || !Number.isSafeInteger(hdrAssetId) || hdrAssetId <= 0) {
    throw new Error(`Некорректные заголовки идентичности релиза от api.tinkerglass.org для ${id}`);
  }

  const zipBytes = new Uint8Array(await resp.arrayBuffer());
  const actualSha = await sha256Hex(zipBytes);
  if (actualSha !== sha256) {
    throw new Error(`Контрольная сумма SHA-256 архива ${id} не совпала`);
  }
  const release = await parseModReleaseZip(zipBytes, sha256, tag);
  if (release.manifest.id !== id) {
    throw new Error(`Ожидался mod id=${id}, в архиве найден ${release.manifest.id}`);
  }

  return {
    release,
    identity: {
      source: `https://github.com/${owner}/${repoName}`,
      tag: hdrTag,
      releaseId: hdrReleaseId,
      assetId: hdrAssetId,
      sha256: hdrSha,
    },
  };
}

async function readCurrentConfigFiles(dev, dir) {
  const base = `${VENDOR_ROOT}/${dir}`;
  const [indexText, menuText, settingsText] = await Promise.all([
    dev.pullText(`${base}/index`),
    dev.pullText(`${base}/menu`).catch(() => ""),
    dev.pullText(`${base}/settings`).catch(() => "tinkerglass-settings\t1\n"),
  ]);
  return { indexText, menuText, settingsText };
}

export async function prepareOverlayInstall({ dev, modSpecs, target = "ram", log = () => {} }) {
  requirePermissive(dev);
  const status = await getDeviceStatus(dev);
  if (!status || !status.installed || !status.dir) {
    throw new NotInstalledError();
  }
  if (status.index_error) {
    throw new Error(`Повреждён индекс установленного tinkerglass: ${status.index_error}`);
  }

  log(`Текущая версия на очках: ${status.version} (${status.ram ? "RAM" : "/vendor"}, модов: ${status.mods?.length ?? 0})`);
  const [{ indexText, menuText, settingsText }, fetched] = await Promise.all([
    readCurrentConfigFiles(dev, status.dir),
    Promise.all(modSpecs.map((spec) => fetchModArchive({ ...spec, log }))),
  ]);

  const plan = await buildOverlayPlan({
    currentIndexText: indexText,
    currentMenuText: menuText,
    currentSettingsText: settingsText,
    newItems: fetched,
    firmwareVersion: dev.firmware?.version ?? null,
    target,
  });

  return {
    status,
    modSpecs,
    fetched,
    plan,
    needsLeaveRam: target === "vendor" && Boolean(status.ram),
  };
}

async function stageKeptFilesOnDevice(dev, sourceDir, stageFilesDir, keptFiles, log) {
  if (!keptFiles.length) return;
  const dirs = new Set([stageFilesDir]);
  for (const f of keptFiles) {
    const slash = f.path.lastIndexOf("/");
    if (slash > 0) dirs.add(`${stageFilesDir}/${f.path.slice(0, slash)}`);
  }
  const dirList = [...dirs];
  for (let i = 0; i < dirList.length; i += 30) {
    const batch = dirList.slice(i, i + 30).map(shq).join(" ");
    await dev.shOk(`umask 022; mkdir -p ${batch}`);
  }
  log(`Копирование ${keptFiles.length} существующих файлов на очках…`);
  for (let i = 0; i < keptFiles.length; i += 20) {
    const batch = keptFiles.slice(i, i + 20);
    const cmds = batch.map((f) => `cp ${shq(`${sourceDir}/${f.path}`)} ${shq(`${stageFilesDir}/${f.path}`)}`);
    await dev.shOk(cmds.join(" && "));
  }
}

async function uploadNewFiles(dev, stageDir, plan, log, onProgress) {
  const stageFilesDir = `${stageDir}/files`;
  const dirs = new Set([stageFilesDir]);
  for (const f of plan.uploadFiles) {
    const slash = f.path.lastIndexOf("/");
    if (slash > 0) dirs.add(`${stageFilesDir}/${f.path.slice(0, slash)}`);
  }
  await dev.shOk(`umask 022; mkdir -p ${[...dirs].map(shq).join(" ")}`);

  const total = plan.uploadFiles.reduce((s, f) => s + f.data.length, 0);
  let done = 0;
  log(`Загрузка ${plan.uploadFiles.length} новых файлов (${Math.round(total / 1024)} КБ)…`);
  for (const f of plan.uploadFiles) {
    await dev.push(`${stageFilesDir}/${f.path}`, f.data, Number.parseInt(f.mode, 8));
    done += f.data.length;
    onProgress?.(done, total);
  }
  await dev.push(`${stageDir}/index`, new TextEncoder().encode(plan.indexText), 0o644);
  await dev.shOk(`chmod 755 ${shq(`${stageFilesDir}/bin/tgd`)}`);
}

async function waitHealthySession(dev, expectedDir, log, onHealth) {
  const t0 = Date.now();
  const timeoutMs = 90_000;
  let seenRunning = false;
  let toldEarly = false;
  let last = null;

  while (Date.now() - t0 < timeoutMs) {
    await sleep(1000);
    let s;
    try {
      s = await retrying(dev, () => getDeviceStatus(dev), 4, log);
    } catch (e) {
      log(`Ожидание статуса: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (!s) continue;
    if (expectedDir && !String(s.session?.info ?? "").split(/\s+/).includes(`dir=${expectedDir}`)) {
      s = { ...s, session: { ...s.session, info: null, health: null } };
    }
    last = s;
    const elapsedS = Math.round((Date.now() - t0) / 1000);
    onHealth?.({ elapsedS, totalS: HEALTH_CHECK_S, status: s });

    if (!toldEarly && isRunningEarly(s) && !isHealthy(s)) {
      toldEarly = true;
      const h = kv(s.session.health);
      log(`Модули загружены (${h.loaded}/${h.expected}), ожидание полной проверки здоровья (${HEALTH_CHECK_S} с)…`);
    }
    if (isHealthy(s)) return s;
    if (s.session?.running) seenRunning = true;
    else if (seenRunning || Date.now() - t0 >= 6000) return s;
  }
  return last;
}

export async function executeOverlayInstall({
  dev,
  prepared,
  target = "ram",
  log = () => {},
  onStep = () => {},
  onProgress = () => {},
  onHealth = () => {},
}) {
  requirePermissive(dev);
  const ram = target === "ram";
  let status = await getDeviceStatus(dev);
  if (!status || !status.installed || !status.dir) throw new NotInstalledError();

  let plan = prepared.plan;
  if (!ram && status.ram) {
    onStep("leave-ram");
    log("Завершение текущей RAM-сессии перед записью на /vendor…");
    await tgdOk(dev, "leave-ram");
    status = await getDeviceStatus(dev);
    if (!status || !status.installed || !status.dir) {
      throw new Error("На очках была только временная RAM-сессия без базовой установки на /vendor. Сначала установите tinkerglass на tinkerglass.org/app.");
    }
    if (status.ram) {
      throw new Error("Не удалось завершить временную RAM-сессию перед записью на /vendor");
    }
    const { indexText, menuText, settingsText } = await readCurrentConfigFiles(dev, status.dir);
    plan = await buildOverlayPlan({
      currentIndexText: indexText,
      currentMenuText: menuText,
      currentSettingsText: settingsText,
      newItems: prepared.fetched,
      firmwareVersion: dev.firmware?.version ?? null,
      target: "vendor",
    });
  } else if (status.dir !== prepared.status.dir) {
    throw new Error("Состояние модов на очках изменилось. Подготовьте план установки заново.");
  }

  const wasArmed = Boolean(status.armed);
  const sourceDir = `${VENDOR_ROOT}/${status.dir}`;

  onStep("stop");
  if (status.session?.running) {
    log("Остановка текущей сессии UI…");
    await retrying(dev, () => tgdOk(dev, "stop"), 4, log);
  }

  onStep("upload");
  const uuid = crypto.randomUUID();
  const stage = `${UPLOADS_DIR}/${uuid}`;
  let allocated = false;
  let commitRes;
  try {
    await dev.shOk(
      `umask 022; [ ! -L ${shq(DATA_ROOT)} ] && mkdir -p -m 0755 ${shq(DATA_ROOT)} && ` +
      `[ ! -L ${shq(UPLOADS_DIR)} ] && mkdir -p -m 0755 ${shq(UPLOADS_DIR)} && mkdir -m 0755 ${shq(stage)}`,
    );
    allocated = true;
    await stageKeptFilesOnDevice(dev, sourceDir, `${stage}/files`, plan.keptFiles, log);
    await uploadNewFiles(dev, stage, plan, log, onProgress);

    onStep("commit");
    log(ram ? "Коммит сборки в RAM (tmpfs, /vendor не трогается)…" : "Атомарный коммит на /vendor (с возвратом в read-only)…");
    commitRes = await tgd(dev, `commit ${shq(stage)}${ram ? " --ram" : ""}`, `${stage}/files/bin/tgd`);
    if (!commitRes.ok) throw new Error(commitRes.error || "tgd commit завершился с ошибкой");
  } catch (e) {
    if (allocated) {
      await dev.sh(`[ ! -L ${shq(DATA_ROOT)} ] && [ ! -L ${shq(UPLOADS_DIR)} ] && rm -rf ${shq(stage)}`).catch(() => {});
    }
    throw e;
  }

  if (!ram && (typeof commitRes.install_id !== "string" || !/^[0-9a-f]{32}$/.test(commitRes.install_id))) {
    throw new Error("Версия записана, но tgd не вернул install_id; запуск отменён для безопасности.");
  }

  const modIds = plan.changes.map((c) => c.id).join(",");
  await tgd(dev, `journal ${shq(`${ram ? "RAM overlay" : "overlay"} ${plan.dir} (${modIds}) by tinkerglass-mods`)}`).catch(() => {});

  onStep("start");
  log("Запуск новой сессии tinkerglass…");
  await retrying(dev, () => tgdOk(dev, "start --detach", `runcon ${SESSION_DOMAIN} ${CURRENT_TGD}`), 4, log);

  onStep("health");
  log(`Проверка здоровья модулей (${HEALTH_CHECK_S} с)…`);
  const after = await waitHealthySession(dev, plan.dir, log, onHealth);

  onStep("finish");
  if (isHealthy(after)) {
    if (!ram) {
      const armFlag = wasArmed ? "arm" : "disarm";
      const st = await retrying(
        dev,
        () => tgd(dev, `settle ${shq(plan.dir)} ${shq(String(commitRes.install_id))} ${armFlag}`),
        4,
        log,
      );
      if (!st.ok) {
        throw new Error(`Сессия запустилась, но settle не подтверждён: ${st.error}`);
      }
      log(`Установка закреплена (boot start: ${wasArmed ? "включён" : "выключен"}).`);
    } else {
      log("RAM-сессия активна и здорова! После перезагрузки вернутся прежние моды с /vendor.");
    }
    const finalStatus = await getDeviceStatus(dev).catch(() => after);
    return { ok: true, dir: plan.dir, ram, status: finalStatus };
  }

  const who = suspectFrom(after);
  const previous = typeof commitRes.previous === "string" ? commitRes.previous : null;
  let rollbackMsg = "";
  if (!ram && previous) {
    log(`Проверка не пройдена (${who ? `подозрение на ${who}` : "нет ответа"}). Откат на ${previous}…`);
    const rb = await tgd(dev, `revert ${shq(plan.dir)} ${shq(String(commitRes.install_id))} ${shq(previous)}`);
    if (rb.ok && rb.swapped) {
      rollbackMsg = ` Выполнен автоматический откат на ${previous}.`;
      await retrying(dev, () => tgdOk(dev, "start --detach", `runcon ${SESSION_DOMAIN} ${CURRENT_TGD}`), 4, log).catch(() => {});
    } else {
      rollbackMsg = ` Ошибка отката: ${rb.error ?? "неизвестно"}.`;
    }
  }
  throw new Error(
    `Новая сборка не прошла проверку здоровья${who ? ` (возможная причина: ${who})` : ""}.${rollbackMsg}`,
  );
}

export async function leaveRamSession(dev, log = () => {}) {
  requirePermissive(dev);
  log("Остановка RAM-сессии (tgd leave-ram)…");
  await tgdOk(dev, "leave-ram");
  const s = await getDeviceStatus(dev);
  if (s?.installed && !s.session?.running) {
    log("Восстановление постоянной сессии с /vendor…");
    await retrying(dev, () => tgdOk(dev, "start --detach", `runcon ${SESSION_DOMAIN} ${CURRENT_TGD}`), 4, log);
    await waitHealthySession(dev, s.dir, log);
  }
  return getDeviceStatus(dev);
}
