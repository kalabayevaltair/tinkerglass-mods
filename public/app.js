// Static catalog, GitHub release auto-fetch with multi-layer fallback, CLI copy,
// screenshot lightbox, and lazy-loaded WebUSB overlay installer integration.

const CACHE_KEY = "tg_mods_releases_v1";
const CACHE_TTL_MS = 10 * 60 * 1000;
const MOD_PROXY_REPOS_URL = "https://api.tinkerglass.org/repos";

const state = {
  mods: [],
  releases: new Map(), // repo -> releaseMeta
  cliMode: "ram", // "ram" | "vendor"
  installer: null,
  dev: null,
  status: null,
  installing: false,
  lightbox: { items: [], index: 0 },
};

const $ = (sel) => document.querySelector(sel);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(text) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  return `${Math.round(bytes / 1024)} КБ`;
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("ru-RU", { year: "numeric", month: "short", day: "numeric" });
}

function isWebUsbAvailable() {
  return typeof navigator !== "undefined" && "usb" in navigator && window.isSecureContext;
}

function detectBrowserWarning() {
  const el = $("#browser-warning");
  if (!el) return;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (isWebUsbAvailable()) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  if (ios) {
    el.innerHTML =
      "<strong>iPhone / iPad не поддерживают WebUSB:</strong> Apple блокирует доступ к USB в браузерах на iOS/iPadOS. " +
      "Вы можете просмотреть скриншоты, скачать архивы или скопировать CLI-команды для ПК.";
  } else if (!window.isSecureContext) {
    el.innerHTML =
      "<strong>Требуется HTTPS:</strong> браузер разрешает WebUSB только на защищённых HTTPS-страницах или localhost.";
  } else {
    el.innerHTML =
      "<strong>В этом браузере нет WebUSB:</strong> для прямой установки с сайта откройте страницу в <strong>Chrome, Edge, Brave</strong> или Opera (ПК / Android). " +
      "Копирование CLI-команд и скачивание архивов доступны и здесь.";
  }
}

function readCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || Date.now() - parsed.ts > CACHE_TTL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function writeCache(data) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data }));
  } catch {
    /* ignore private mode */
  }
}

async function fetchGitHubLatest(mod) {
  const resp = await fetch(`https://api.github.com/repos/${mod.repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
    cache: "no-store",
  });
  if (!resp.ok) throw new Error(`GitHub HTTP ${resp.status}`);
  const rel = await resp.json();
  const asset = (rel.assets ?? []).find((a) => a.name === "tinkerglass-mod.zip")
    ?? (rel.assets ?? []).find((a) => /^tinkerglass-mod.*\.zip$/i.test(a.name));
  if (!asset) throw new Error("No tinkerglass-mod.zip asset");
  let sha256 = null;
  if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:")) {
    sha256 = asset.digest.slice(7).toLowerCase();
  }
  const tag = rel.tag_name || mod.fallback.tag;
  return {
    tag,
    version: tag.replace(/^v/, ""),
    publishedAt: rel.published_at || mod.fallback.publishedAt,
    sha256: sha256 || (tag === mod.fallback.tag ? mod.fallback.sha256 : null),
    size: asset.size || mod.fallback.size,
    assetName: asset.name,
    releaseUrl: rel.html_url || `https://github.com/${mod.repo}/releases/tag/${tag}`,
    downloadUrl: asset.browser_download_url,
    sourceLabel: "GitHub Live",
  };
}

async function fetchProxyCatalogMap() {
  const resp = await fetch(MOD_PROXY_REPOS_URL, { cache: "no-store" });
  if (!resp.ok) throw new Error(`Proxy HTTP ${resp.status}`);
  const data = await resp.json();
  const map = new Map();
  for (const repoEntry of data.repos ?? []) {
    const latestRel = (repoEntry.releases ?? [])[0];
    if (!latestRel) continue;
    for (const [id, variants] of Object.entries(latestRel.mods ?? {})) {
      const v = (variants ?? [])[0];
      if (!v) continue;
      map.set(repoEntry.url, {
        id,
        tag: latestRel.tag,
        version: v.manifest?.version || latestRel.tag.replace(/^v/, ""),
        sha256: v.sha256,
        size: v.size,
      });
    }
  }
  return map;
}

async function resolveReleases(force = false) {
  if (!force) {
    const cached = readCache();
    if (cached) {
      for (const mod of state.mods) {
        if (cached[mod.repo]) state.releases.set(mod.repo, cached[mod.repo]);
      }
      renderMods();
      return;
    }
  }

  let proxyMap = null;
  const freshCache = {};
  await Promise.all(
    state.mods.map(async (mod) => {
      try {
        const live = await fetchGitHubLatest(mod);
        if (!live.sha256) {
          proxyMap ??= await fetchProxyCatalogMap().catch(() => new Map());
          const p = proxyMap.get(`https://github.com/${mod.repo}`);
          if (p && p.tag === live.tag) live.sha256 = p.sha256;
        }
        state.releases.set(mod.repo, live);
        freshCache[mod.repo] = live;
      } catch {
        // Silent fallback to api.tinkerglass.org, then static mods.json fallback
        try {
          proxyMap ??= await fetchProxyCatalogMap().catch(() => new Map());
          const p = proxyMap.get(`https://github.com/${mod.repo}`);
          if (p) {
            const rel = {
              tag: p.tag,
              version: p.version,
              publishedAt: p.tag === mod.fallback.tag ? mod.fallback.publishedAt : null,
              sha256: p.sha256,
              size: p.size,
              assetName: "tinkerglass-mod.zip",
              releaseUrl: `https://github.com/${mod.repo}/releases/tag/${p.tag}`,
              downloadUrl: `https://github.com/${mod.repo}/releases/download/${p.tag}/tinkerglass-mod.zip`,
              sourceLabel: "api.tinkerglass.org",
            };
            state.releases.set(mod.repo, rel);
            freshCache[mod.repo] = rel;
            return;
          }
        } catch {
          /* ignore */
        }
        const fb = { ...mod.fallback, sourceLabel: "резервный кэш" };
        state.releases.set(mod.repo, fb);
      }
    }),
  );

  if (Object.keys(freshCache).length) writeCache(freshCache);
  renderMods();
}

function getRelease(mod) {
  return state.releases.get(mod.repo) || { ...mod.fallback, sourceLabel: "резервный кэш" };
}

function buildCliCommand(modsList) {
  const ramFlag = state.cliMode === "ram" ? " --temporary" : "";
  const urls = modsList.map((m) => `https://github.com/${m.repo}`).join(" ");
  return `./tg dev build --core-only && ./tg mod apply --bundle="$(ls -t out/tinkerglass-*.zip | head -n 1)"${ramFlag} --allow-untrusted ${urls}`;
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(successMsg);
  }
}

function devCatalogUrl(mod, rel) {
  if (!rel.sha256) return `https://dev.tinkerglass.org/mods`;
  return `https://dev.tinkerglass.org/mod/github.com/${mod.repo}/${encodeURIComponent(rel.tag)}?mod=${encodeURIComponent(mod.id)}&sha256=${rel.sha256}`;
}

function installedBadgeFor(mod, rel) {
  const mods = state.status?.mods;
  if (!mods) return "";
  const found = mods.find((m) => m.id === mod.id);
  if (!found) return `<span class="badge badge-source">Не установлен</span>`;
  if (found.version === rel.version) {
    return `<span class="badge badge-installed">✓ Установлен v${escapeHtml(found.version)}</span>`;
  }
  return `<span class="badge badge-beta">Установлен v${escapeHtml(found.version)} → v${escapeHtml(rel.version)}</span>`;
}

function renderMods() {
  const grid = $("#mods-grid");
  if (!grid) return;
  if (!state.mods.length) {
    grid.innerHTML = `<div class="card">Нет модов в mods.json.</div>`;
    return;
  }

  grid.innerHTML = state.mods
    .map((mod) => {
      const rel = getRelease(mod);
      const maturityClass = mod.maturity === "beta" ? "badge-beta" : mod.maturity === "alpha" ? "badge-alpha" : "badge-stable";
      const shaShort = rel.sha256 ? `${rel.sha256.slice(0, 16)}…${rel.sha256.slice(-8)}` : "неизвестен";
      const webUsbDisabled = !isWebUsbAvailable() || !rel.sha256 ? "disabled" : "";

      const galleryHtml = (mod.screenshots ?? [])
        .map((shot, idx) => {
          const url = `https://raw.githubusercontent.com/${mod.repo}/${mod.branch || "main"}/${shot.path}`;
          return `
            <button type="button" class="gallery-thumb" data-lightbox-mod="${escapeHtml(mod.id)}" data-lightbox-idx="${idx}" title="${escapeHtml(shot.caption)}">
              <img src="${escapeHtml(url)}" alt="${escapeHtml(shot.caption)}" loading="lazy" />
              <span>${escapeHtml(shot.caption)}</span>
            </button>
          `;
        })
        .join("");

      return `
        <article class="card mod-card" data-mod-id="${escapeHtml(mod.id)}">
          <div class="mod-top">
            <div>
              <div class="mod-title-row">
                <h3>${escapeHtml(mod.name)}</h3>
                <span class="badge ${maturityClass}">${escapeHtml(mod.maturity)}</span>
                ${installedBadgeFor(mod, rel)}
              </div>
              <p class="mod-tagline">${escapeHtml(mod.tagline)}</p>
            </div>
            <div class="release-meta">
              <span class="release-ver">${escapeHtml(rel.tag)}</span>
              <span>${escapeHtml(formatDate(rel.publishedAt))}</span>
              <span>· ${escapeHtml(formatBytes(rel.size))}</span>
              <span class="badge badge-source">${escapeHtml(rel.sourceLabel)}</span>
            </div>
          </div>

          <p class="mod-summary">${escapeHtml(mod.summary)}</p>

          <ul class="mod-highlights">
            ${(mod.highlights ?? []).map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
          </ul>

          <div class="tag-row">
            ${(mod.tags ?? []).map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}
          </div>

          ${mod.replacesNote || mod.safetyNote ? `
            <div class="mod-notes">
              ${mod.replacesNote ? `<div class="note-box note-replace">ℹ ${escapeHtml(mod.replacesNote)}</div>` : ""}
              ${mod.safetyNote ? `<div class="note-box">⚠ ${escapeHtml(mod.safetyNote)}</div>` : ""}
            </div>
          ` : ""}

          ${galleryHtml ? `<div class="gallery-strip">${galleryHtml}</div>` : ""}

          <div class="mod-meta-bar">
            <div class="sha-group">
              <span class="small muted">SHA-256:</span>
              <code class="sha-code" title="${escapeHtml(rel.sha256 || "")}">${escapeHtml(shaShort)}</code>
              ${rel.sha256 ? `<button type="button" class="btn btn-sm btn-ghost" data-copy-sha="${escapeHtml(rel.sha256)}">Копировать SHA</button>` : ""}
            </div>
            <div class="ext-links">
              <a href="${escapeHtml(rel.releaseUrl)}" target="_blank" rel="noopener">GitHub Release ↗</a>
              <a href="${escapeHtml(rel.downloadUrl)}" target="_blank" rel="noopener">tinkerglass-mod.zip ↗</a>
              <a href="${escapeHtml(devCatalogUrl(mod, rel))}" target="_blank" rel="noopener">dev.tinkerglass.org ↗</a>
            </div>
          </div>

          <div class="mod-actions">
            <button type="button" class="btn btn-safe" data-install-mod="${escapeHtml(mod.id)}" data-target="ram" ${webUsbDisabled}>
              ⚡ Попробовать в RAM
            </button>
            <button type="button" class="btn btn-vendor" data-install-mod="${escapeHtml(mod.id)}" data-target="vendor" ${webUsbDisabled}>
              💾 На /vendor
            </button>
            <button type="button" class="btn btn-ghost" data-copy-cli="${escapeHtml(mod.id)}">
              📋 Копировать CLI (${state.cliMode === "ram" ? "RAM" : "/vendor"})
            </button>
          </div>
        </article>
      `;
    })
    .join("");
}

function updateDeviceUI() {
  const pill = $("#device-status-pill");
  const btnConnect = $("#btn-connect");
  const btnRefresh = $("#btn-refresh-device");
  const btnLeaveRam = $("#btn-leave-ram");
  const btnDisconnect = $("#btn-disconnect");
  const telFw = $("#tel-fw");
  const telTg = $("#tel-tg");
  const telMode = $("#tel-mode");
  const telMods = $("#tel-mods");
  const chipsWrap = $("#installed-list-wrap");
  const chipsEl = $("#installed-chips");

  if (!state.dev) {
    pill.className = "status-pill status-idle";
    pill.textContent = "Очки не подключены";
    btnConnect.classList.remove("hidden");
    btnRefresh.classList.add("hidden");
    btnLeaveRam.classList.add("hidden");
    btnDisconnect.classList.add("hidden");
    telFw.textContent = "—";
    telTg.textContent = "—";
    telMode.textContent = "—";
    telMods.textContent = "—";
    chipsWrap.classList.add("hidden");
    renderMods();
    return;
  }

  btnConnect.classList.add("hidden");
  btnRefresh.classList.remove("hidden");
  btnDisconnect.classList.remove("hidden");

  const fw = state.dev.firmware?.version ?? "неизвестна";
  telFw.textContent = fw;

  const s = state.status;
  if (!s || !s.installed) {
    pill.className = "status-pill status-warn";
    pill.textContent = `Goggles 3 (${fw}) · tinkerglass не установлен`;
    telTg.textContent = "Не установлен";
    telMode.textContent = "—";
    telMods.textContent = "0";
    btnLeaveRam.classList.add("hidden");
    chipsWrap.classList.add("hidden");
    renderMods();
    return;
  }

  const userMods = (s.mods ?? []).filter((m) => m.kind !== "core");
  const modeText = s.ram ? "RAM (временно)" : `/vendor (${s.armed ? "автозапуск ВКЛ" : "автозапуск ВЫКЛ"})`;
  pill.className = `status-pill ${s.ram ? "status-ram" : "status-ok"}`;
  pill.textContent = `Goggles 3 · ${fw} · tg ${s.version} · ${s.ram ? "RAM" : "/vendor"}`;
  telTg.textContent = `${s.version} (${s.dir})`;
  telMode.textContent = modeText;
  telMods.textContent = `${userMods.length} польз. + ${(s.mods?.length ?? 0) - userMods.length} core`;

  btnLeaveRam.classList.toggle("hidden", !s.ram);
  if (userMods.length) {
    chipsWrap.classList.remove("hidden");
    chipsEl.innerHTML = userMods
      .map((m) => `<span class="installed-chip">${escapeHtml(m.id)} ${escapeHtml(m.version)}</span>`)
      .join("");
  } else {
    chipsWrap.classList.add("hidden");
  }

  renderMods();
}

async function loadInstaller() {
  if (!state.installer) {
    state.installer = await import("./dist/webusb-installer.js");
  }
  return state.installer;
}

async function connectInteractive({ pickAdbOnly = false } = {}) {
  const mod = await loadInstaller();
  const btn = $("#btn-connect");
  if (btn) btn.disabled = true;
  try {
    const dev = await mod.connectGoggles({ pickAdbOnly });
    state.dev = dev;
    state.status = await mod.getDeviceStatus(dev);
    updateDeviceUI();
    showToast("Очки подключены!");
    return dev;
  } catch (e) {
    if (e instanceof mod.NeedSecondClickError) {
      openModal({
        title: "Требуется повторный выбор USB-устройства",
        eyebrow: "WEBUSB ADB",
        bodyHtml: `
          <div class="alert-box warn">ADB включён и очки переподключились. Нажмите кнопку ниже и выберите DJI Goggles 3 в окне браузера.</div>
          <div class="bundle-actions">
            <button type="button" class="btn btn-primary" id="btn-second-click-connect">Выбрать очки в ADB-режиме</button>
          </div>
        `,
      });
      $("#btn-second-click-connect")?.addEventListener("click", async () => {
        closeModal();
        try {
          await connectInteractive({ pickAdbOnly: true });
        } catch (err2) {
          showErrorModal("Ошибка подключения", err2);
        }
      });
      return null;
    }
    throw e;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openModal({ title, eyebrow = "WEBUSB OVERLAY INSTALLER", bodyHtml }) {
  $("#install-modal-title").textContent = title;
  $("#install-modal-eyebrow").textContent = eyebrow;
  $("#install-modal-body").innerHTML = bodyHtml;
  $("#install-modal").classList.remove("hidden");
}

function closeModal() {
  $("#install-modal").classList.add("hidden");
}

function showErrorModal(title, err) {
  if (err?.name === "NotFoundError") {
    closeModal();
    showToast("Выбор USB-устройства отменён");
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const isNotInstalled = err?.name === "NotInstalledError";
  openModal({
    title,
    eyebrow: "ВНИМАНИЕ",
    bodyHtml: `
      <div class="alert-box bad">${escapeHtml(msg)}</div>
      ${isNotInstalled ? `<p><a class="btn btn-primary" href="https://tinkerglass.org/app" target="_blank" rel="noopener">Открыть tinkerglass.org/app ↗</a></p>` : ""}
      <div><button type="button" class="btn btn-ghost" id="btn-err-ok">Понятно</button></div>
    `,
  });
  $("#btn-err-ok")?.addEventListener("click", closeModal);
}

async function startInstallFlow(modsList, target) {
  if (!isWebUsbAvailable()) {
    showErrorModal("WebUSB недоступен", "Для прямой установки откройте страницу в Chrome, Edge или Brave по HTTPS.");
    return;
  }

  let modSpecs;
  try {
    modSpecs = modsList.map((m) => {
      const rel = getRelease(m);
      if (!rel.sha256) throw new Error(`Для ${m.name} неизвестен SHA-256 архива.`);
      return { id: m.id, repo: m.repo, tag: rel.tag, sha256: rel.sha256, name: m.name };
    });
  } catch (err) {
    showErrorModal("Ошибка метаданных мода", err);
    return;
  }

  const logs = [];
  const appendLog = (line) => {
    logs.push(line);
    const logEl = $("#install-log-box");
    if (logEl) {
      logEl.textContent = logs.join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }
  };

  openModal({
    title: target === "ram" ? "Подготовка RAM-установки" : "Подготовка установки на /vendor",
    bodyHtml: `
      <p id="prep-status-text">Подключение к очкам, проверка индекса и загрузка архивов…</p>
      <div class="progress-track"><div class="progress-fill" style="width: 35%"></div></div>
      <pre class="log-box" id="install-log-box"></pre>
    `,
  });

  try {
    const installer = await loadInstaller();
    if (!state.dev) {
      appendLog("Запрос WebUSB-доступа к DJI Goggles 3…");
      try {
        state.dev = await installer.connectGoggles({ log: appendLog });
      } catch (e) {
        if (e instanceof installer.NeedSecondClickError) {
          openModal({
            title: "Очки переключились в ADB",
            bodyHtml: `
              <div class="alert-box warn">Нажмите кнопку ниже, выберите очки в окне браузера, и установка продолжится автоматически.</div>
              <div class="bundle-actions">
                <button type="button" class="btn btn-primary" id="btn-resume-second-click">Выбрать очки и продолжить</button>
              </div>
            `,
          });
          $("#btn-resume-second-click")?.addEventListener("click", async () => {
            try {
              state.dev = await installer.connectGoggles({ pickAdbOnly: true });
              state.status = await installer.getDeviceStatus(state.dev);
              updateDeviceUI();
              void startInstallFlow(modsList, target);
            } catch (err2) {
              showErrorModal("Ошибка подключения", err2);
            }
          });
          return;
        }
        throw e;
      }
      state.status = await installer.getDeviceStatus(state.dev);
      updateDeviceUI();
    }

    const prepared = await installer.prepareOverlayInstall({
      dev: state.dev,
      modSpecs,
      target,
      log: appendLog,
    });
    state.status = prepared.status;
    updateDeviceUI();

    const p = prepared.plan;
    const isRam = target === "ram";
    const changesHtml = p.changes
      .map(
        (c) => `<li><strong>${escapeHtml(c.name)}</strong> (<span class="mono">${escapeHtml(c.id)}</span>): ${
          c.action === "replace"
            ? `обновление/замена <span class="mono">${escapeHtml(c.fromVersion)} → ${escapeHtml(c.toVersion)}</span>`
            : `добавление <span class="mono">${escapeHtml(c.toVersion)}</span>`
        }</li>`,
      )
      .join("");

    const keptHtml = p.keptMods.length
      ? p.keptMods.map((m) => `<span class="installed-chip">${escapeHtml(m.id)} ${escapeHtml(m.version)}</span>`).join("")
      : `<span class="muted small">Только системные модули core.*</span>`;

    openModal({
      title: isRam ? "План установки в RAM (до перезагрузки)" : "План постоянной установки на /vendor",
      bodyHtml: `
        <div class="alert-box ${isRam ? "ok" : "warn"}">${
          isRam
            ? "Безопасный RAM-режим: раздел /vendor НЕ меняется. При перезагрузке очков или выходе из RAM вернутся прежние моды."
            : "Постоянная установка: раздел /vendor будет временно перемонтирован на запись, атомарно обновлён и проверен 35-секундным health-check (с возвратом в read-only)."
        }</div>
        ${prepared.needsLeaveRam ? `<div class="alert-box warn">Сейчас запущена временная RAM-сессия. Перед записью на /vendor она будет завершена, чтобы временные моды не попали в постоянную память.</div>` : ""}
        <div>
          <div class="small muted">Будут установлены / обновлены:</div>
          <ul class="plan-list">${changesHtml}</ul>
        </div>
        <div>
          <div class="small muted">Сохраняются без изменений (${p.keptMods.length} польз. + ${p.coreMods.length} core):</div>
          <div class="installed-chips" style="margin-top:6px">${keptHtml}</div>
        </div>
        <div class="small muted">
          Итоговый размер: <strong class="mono">${formatBytes(p.totalBytes)}</strong>${isRam ? ` (лимит RAM: ${formatBytes(p.ramLimitBytes)})` : ""} · Версия сборки: <span class="mono">${escapeHtml(p.dir)}</span>
        </div>
        <div class="bundle-actions">
          <button type="button" class="btn ${isRam ? "btn-safe" : "btn-vendor"}" id="btn-confirm-install">
            ${isRam ? "⚡ Запустить в RAM" : "💾 Установить на /vendor"}
          </button>
          <button type="button" class="btn btn-ghost" id="btn-cancel-install">Отмена</button>
        </div>
      `,
    });

    $("#btn-cancel-install")?.addEventListener("click", closeModal);
    $("#btn-confirm-install")?.addEventListener("click", async () => {
      openModal({
        title: isRam ? "Запуск в RAM…" : "Установка на /vendor…",
        bodyHtml: `
          <p id="exec-step-label">Подготовка staging-каталога…</p>
          <div class="progress-track"><div class="progress-fill" id="exec-progress-fill" style="width: 10%"></div></div>
          <pre class="log-box" id="install-log-box">${escapeHtml(logs.join("\n"))}</pre>
        `,
      });

      const stepLabels = {
        "leave-ram": "Завершение временной RAM-сессии…",
        stop: "Остановка текущей сессии UI…",
        upload: "Копирование существующих и загрузка новых модов…",
        commit: isRam ? "Монтирование tmpfs и коммит сборки…" : "Атомарный коммит на /vendor…",
        start: "Запуск dji_glasses с обновлённым набором модов…",
        health: "Проверка здоровья модулей (до 35 сек)…",
        finish: "Завершение установки…",
      };

      try {
        state.installing = true;
        const result = await installer.executeOverlayInstall({
          dev: state.dev,
          prepared,
          target,
          log: appendLog,
          onStep: (step) => {
            const labelEl = $("#exec-step-label");
            if (labelEl && stepLabels[step]) labelEl.textContent = stepLabels[step];
            const fillEl = $("#exec-progress-fill");
            if (fillEl) {
              const pctMap = { "leave-ram": 15, stop: 25, upload: 45, commit: 65, start: 75, health: 88, finish: 100 };
              fillEl.style.width = `${pctMap[step] ?? 50}%`;
            }
          },
          onProgress: (done, total) => {
            const fillEl = $("#exec-progress-fill");
            if (fillEl && total > 0) {
              fillEl.style.width = `${Math.round(30 + (done / total) * 30)}%`;
            }
          },
          onHealth: ({ elapsedS, totalS }) => {
            const labelEl = $("#exec-step-label");
            const fillEl = $("#exec-progress-fill");
            if (labelEl) labelEl.textContent = `Проверка здоровья модулей: ${elapsedS} / ${totalS} сек…`;
            if (fillEl) fillEl.style.width = `${Math.min(98, Math.round(75 + (elapsedS / totalS) * 23))}%`;
          },
        });

        state.status = result.status;
        updateDeviceUI();

        openModal({
          title: "Готово!",
          eyebrow: "УСПЕШНО",
          bodyHtml: `
            <div class="alert-box ok">Моды успешно установлены (${result.ram ? "в RAM до перезагрузки" : "постоянно на /vendor"}) и прошли проверку здоровья!</div>
            <p class="small muted">Активная сборка: <span class="mono">${escapeHtml(result.dir)}</span>. Откройте на очках <strong>More → tinkerglass → Mods</strong>.</p>
            <details>
              <summary class="small muted" style="cursor:pointer">Показать технический лог</summary>
              <pre class="log-box" style="margin-top:8px">${escapeHtml(logs.join("\n"))}</pre>
            </details>
            <div><button type="button" class="btn btn-primary" id="btn-done-ok">Закрыть</button></div>
          `,
        });
        $("#btn-done-ok")?.addEventListener("click", closeModal);
      } catch (execErr) {
        showErrorModal("Ошибка установки", execErr);
        const body = $("#install-modal-body");
        if (body && logs.length) {
          body.insertAdjacentHTML(
            "beforeend",
            `<details><summary class="small muted" style="cursor:pointer">Лог операции</summary><pre class="log-box" style="margin-top:8px">${escapeHtml(logs.join("\n"))}</pre></details>`,
          );
        }
        state.status = await installer.getDeviceStatus(state.dev).catch(() => state.status);
        updateDeviceUI();
      } finally {
        state.installing = false;
      }
    });
  } catch (err) {
    showErrorModal("Не удалось подготовить установку", err);
  }
}

function openLightbox(modId, idx) {
  const mod = state.mods.find((m) => m.id === modId);
  if (!mod || !mod.screenshots?.length) return;
  state.lightbox.items = mod.screenshots.map((s) => ({
    url: `https://raw.githubusercontent.com/${mod.repo}/${mod.branch || "main"}/${s.path}`,
    caption: `${mod.name} — ${s.caption}`,
  }));
  state.lightbox.index = Math.max(0, Math.min(idx, state.lightbox.items.length - 1));
  renderLightbox();
  $("#lightbox-modal").classList.remove("hidden");
}

function renderLightbox() {
  const { items, index } = state.lightbox;
  if (!items.length) return;
  const current = items[index];
  $("#lightbox-img").src = current.url;
  $("#lightbox-img").alt = current.caption;
  $("#lightbox-caption").textContent = current.caption;
  $("#lightbox-counter").textContent = `${index + 1} / ${items.length}`;
}

function closeLightbox() {
  $("#lightbox-modal").classList.add("hidden");
  $("#lightbox-img").src = "";
}

function wireEvents() {
  document.addEventListener("click", async (e) => {
    const cliSeg = e.target.closest("[data-cli-mode]");
    if (cliSeg) {
      state.cliMode = cliSeg.getAttribute("data-cli-mode") === "vendor" ? "vendor" : "ram";
      document.querySelectorAll("[data-cli-mode]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-cli-mode") === state.cliMode);
      });
      renderMods();
      return;
    }

    const shaBtn = e.target.closest("[data-copy-sha]");
    if (shaBtn) {
      await copyText(shaBtn.getAttribute("data-copy-sha"), "SHA-256 скопирован");
      return;
    }

    const cliBtn = e.target.closest("[data-copy-cli]");
    if (cliBtn) {
      const id = cliBtn.getAttribute("data-copy-cli");
      const mod = state.mods.find((m) => m.id === id);
      if (mod) await copyText(buildCliCommand([mod]), `CLI-команда для ${mod.id} скопирована`);
      return;
    }

    const installBtn = e.target.closest("[data-install-mod]");
    if (installBtn) {
      const id = installBtn.getAttribute("data-install-mod");
      const target = installBtn.getAttribute("data-target") === "vendor" ? "vendor" : "ram";
      const mod = state.mods.find((m) => m.id === id);
      if (mod) void startInstallFlow([mod], target);
      return;
    }

    const lbBtn = e.target.closest("[data-lightbox-mod]");
    if (lbBtn) {
      openLightbox(lbBtn.getAttribute("data-lightbox-mod"), Number(lbBtn.getAttribute("data-lightbox-idx")));
    }
  });

  $("#btn-install-all-ram")?.addEventListener("click", () => void startInstallFlow(state.mods, "ram"));
  $("#btn-install-all-vendor")?.addEventListener("click", () => void startInstallFlow(state.mods, "vendor"));
  $("#btn-copy-all-cli")?.addEventListener("click", () => void copyText(buildCliCommand(state.mods), "CLI-команда для всех модов скопирована"));
  $("#btn-refresh-releases")?.addEventListener("click", () => {
    showToast("Обновление данных с GitHub…");
    void resolveReleases(true);
  });

  $("#btn-connect")?.addEventListener("click", async () => {
    try {
      await connectInteractive();
    } catch (e) {
      showErrorModal("Не удалось подключиться к очкам", e);
    }
  });

  $("#btn-refresh-device")?.addEventListener("click", async () => {
    if (!state.dev) return;
    try {
      const installer = await loadInstaller();
      state.status = await installer.getDeviceStatus(state.dev);
      updateDeviceUI();
      showToast("Статус очков обновлён");
    } catch (e) {
      showErrorModal("Ошибка чтения статуса", e);
    }
  });

  $("#btn-leave-ram")?.addEventListener("click", async () => {
    if (!state.dev) return;
    try {
      const installer = await loadInstaller();
      showToast("Завершение RAM-сессии…");
      state.status = await installer.leaveRamSession(state.dev);
      updateDeviceUI();
      showToast("RAM-сессия завершена");
    } catch (e) {
      showErrorModal("Ошибка выхода из RAM", e);
    }
  });

  $("#btn-disconnect")?.addEventListener("click", async () => {
    await state.dev?.close().catch(() => {});
    state.dev = null;
    state.status = null;
    updateDeviceUI();
    showToast("Очки отключены от вкладки");
  });

  $("#btn-close-install-modal")?.addEventListener("click", closeModal);
  $("#install-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "install-modal") closeModal();
  });

  $("#btn-close-lightbox")?.addEventListener("click", closeLightbox);
  $("#lightbox-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "lightbox-modal") closeLightbox();
  });
  $("#btn-lb-prev")?.addEventListener("click", () => {
    const n = state.lightbox.items.length;
    if (n) {
      state.lightbox.index = (state.lightbox.index - 1 + n) % n;
      renderLightbox();
    }
  });
  $("#btn-lb-next")?.addEventListener("click", () => {
    const n = state.lightbox.items.length;
    if (n) {
      state.lightbox.index = (state.lightbox.index + 1) % n;
      renderLightbox();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!$("#lightbox-modal").classList.contains("hidden")) {
      if (e.key === "Escape") closeLightbox();
      else if (e.key === "ArrowLeft") $("#btn-lb-prev")?.click();
      else if (e.key === "ArrowRight") $("#btn-lb-next")?.click();
    } else if (!$("#install-modal").classList.contains("hidden") && e.key === "Escape") {
      closeModal();
    }
  });
}

async function init() {
  detectBrowserWarning();
  wireEvents();
  if (!isWebUsbAvailable()) {
    $("#btn-connect")?.setAttribute("disabled", "true");
    $("#btn-install-all-ram")?.setAttribute("disabled", "true");
    $("#btn-install-all-vendor")?.setAttribute("disabled", "true");
  } else {
    navigator.usb.addEventListener("disconnect", (e) => {
      if (!state.installing && state.dev && e.device === state.dev.usb) {
        state.dev = null;
        state.status = null;
        updateDeviceUI();
        showToast("Очки отключены от USB");
      }
    });
  }

  try {
    const resp = await fetch("./mods.json", { cache: "no-store" });
    state.mods = await resp.json();
    renderMods();
    void resolveReleases(false);
  } catch {
    $("#mods-grid").innerHTML = `<div class="card alert-box bad">Не удалось загрузить mods.json.</div>`;
  }
}

void init();
