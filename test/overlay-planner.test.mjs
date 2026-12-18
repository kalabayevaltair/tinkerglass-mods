import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { sha256Hex, parseModReleaseZip } from "../src/release-parser.js";
import { buildOverlayPlan, parseIndex } from "../src/overlay-planner.js";

async function buildFakeExistingInstall({ extraMenuEntries = 0 } = {}) {
  const files = [
    { path: "bin/tgd", mode: "0755", label: "exec", sha256: "a".repeat(64), size: 100000 },
    { path: "bin/tg-usbd", mode: "0755", label: "exec", sha256: "b".repeat(64), size: 40000 },
    { path: "boot.rc", mode: "0644", label: "file", sha256: "c".repeat(64), size: 1200 },
    { path: "lib/loader.so", mode: "0644", label: "lib", sha256: "d".repeat(64), size: 50000 },
    { path: "core/display/display.so", mode: "0644", label: "lib", sha256: "e".repeat(64), size: 80000 },
    { path: "core/menu/menu.so", mode: "0644", label: "lib", sha256: "f".repeat(64), size: 60000 },
    { path: "core/hub/hub.so", mode: "0644", label: "lib", sha256: "1".repeat(64), size: 70000 },
    { path: "mods/sounds/sounds.so", mode: "0644", label: "lib", sha256: "2".repeat(64), size: 30000 },
    { path: "mods/background/background.so", mode: "0644", label: "lib", sha256: "3".repeat(64), size: 25000 },
    { path: "mods/background/release.json", mode: "0644", label: "file", sha256: "4".repeat(64), size: 1500 },
    { path: "mods/analog/analog.so", mode: "0644", label: "lib", sha256: "5".repeat(64), size: 45000 },
    { path: "mods/analog/assets/old_only.txt", mode: "0644", label: "file", sha256: "6".repeat(64), size: 200 },
    { path: "menu", mode: "0644", label: "file", sha256: "7".repeat(64), size: 400 },
    { path: "settings", mode: "0644", label: "file", sha256: "8".repeat(64), size: 800 },
  ].sort((a, b) => a.path.localeCompare(b.path));

  const idSeed = new TextEncoder().encode(files.map((f) => `${f.path} ${f.sha256}\n`).join(""));
  const id = (await sha256Hex(idSeed)).slice(0, 8);

  const indexText = [
    "tinkerglass-index 1",
    "version 0.5.0",
    `id ${id}`,
    "sdk 1.5.0",
    ...files.map((f) => `file ${f.path} ${f.mode} ${f.label} ${f.sha256} ${f.size}`),
    "preload lib/loader.so",
    "preload core/display/display.so",
    "preload core/menu/menu.so",
    "preload core/hub/hub.so",
    "preload mods/sounds/sounds.so",
    "preload mods/background/background.so",
    "preload mods/analog/analog.so",
    "mod core.display 1.1.0 core",
    "mod core.menu 1.0.0 core",
    "mod core.settings 1.6.0 core",
    "mod core.hub 1.0.0 core",
    "mod sounds 0.4.0 mod",
    "mod background 0.5.0 mod",
    "mod analog 0.4.2 mod",
    "dir display",
    "dir menu",
    "dir settings",
    "dir hub",
    "dir sounds",
    "dir background",
    "dir analog",
    "boot_rc boot.rc",
  ].join("\n") + "\n";

  const menuLines = [
    "core.settings.0\t100\ttinkerglass\tConsole\tcore/assets/settings-icon.rgba\tcore/bin/tinkerglass_settings\t",
    "analog.0\t200\tAnalog FPV\tOld analog\tmods/analog/assets/icon.rgba\tmods/analog/bin/channels\t",
  ];
  for (let i = 0; i < extraMenuEntries; i++) {
    menuLines.push(`extra_${i}.0\t400\tExtra ${i}\tSub\t\tmods/extra/bin/run\t`);
  }

  const settingsText = [
    "tinkerglass-settings\t1",
    "mod\tsounds\tSounds",
    "bool\tsounds\tenabled\t1\tEnable sounds",
    "live\tsounds\tenabled",
    "mod\tanalog\tAnalog FPV",
    "bool\tanalog\told_flag\t0\tOld Analog Setting",
    "mod\tbackground\tBackground",
    "bool\tbackground\tdim\t0\tDim",
  ].join("\n") + "\n";

  return { indexText, menuText: menuLines.join("\n") + "\n", settingsText };
}

async function makeTestRelease({ id, name, version, preload = false, bin = null, sizePadding = 0, menu = [], config = undefined, home = undefined }) {
  const files = [];
  const entries = {};
  if (preload) {
    const p = `mods/${id}/${id}.so`;
    const data = new Uint8Array(64 + sizePadding);
    data.set([0x7f, 0x45, 0x4c, 0x46]);
    files.push({ path: p, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" });
    entries[`files/${p}`] = data;
  }
  if (bin) {
    const p = `mods/${id}/bin/${bin}`;
    const data = new Uint8Array(128 + sizePadding);
    data.set([0x7f, 0x45, 0x4c, 0x46]);
    files.push({ path: p, size: data.length, sha256: await sha256Hex(data), mode: "0755", label: "exec" });
    entries[`files/${p}`] = data;
  }
  const manifest = {
    schema: 3,
    id,
    name,
    version,
    summary: `${name} summary`,
    sdk: "^1.0.0",
    platforms: { zv902: "1.0.1600" },
    requires: { "core.display": "^1.0.0" },
    capabilities: [`capability for ${id}`],
    build: {
      ...(preload ? { preload: { src: [`${id}.c`] } } : {}),
      ...(bin ? { bins: { [bin]: { src: [`${bin}.c`] } } } : {}),
    },
    ...(menu.length ? { menu } : {}),
    ...(config ? { config } : {}),
    ...(home ? { home } : {}),
  };
  const meta = { schema: 1, sdk: "1.1.0", manifest, files };
  entries["release.json"] = strToU8(JSON.stringify(meta));
  const zip = zipSync(entries, { level: 0 });
  const zipSha = await sha256Hex(zip);
  const release = await parseModReleaseZip(zip, zipSha, `v${version}`);
  return {
    release,
    identity: {
      source: `https://github.com/kalabayevaltair/tinkerglass-mod-${id}`,
      tag: `v${version}`,
      releaseId: 1001,
      assetId: 2002,
      sha256: zipSha,
    },
  };
}

test("buildOverlayPlan preserves existing mods, replaces existing same-id mod, and generates valid index/menu/settings", async () => {
  const existing = await buildFakeExistingInstall();
  const analogNew = await makeTestRelease({
    id: "analog",
    name: "Analog FPV",
    version: "0.5.0",
    preload: true,
    bin: "channels",
    menu: [{ label: "Analog FPV", subtitle: "Field Toolkit", run: "channels", priority: 200 }],
    config: { rssi_alert: { type: "bool", label: "RSSI Alert", default: true, live: true } },
  });
  const bfconfig = await makeTestRelease({
    id: "bfconfig",
    name: "BF Configurator",
    version: "0.2.1",
    preload: false,
    bin: "bfconfig",
    menu: [{ label: "BF Configurator", subtitle: "Betaflight MSP", run: "bfconfig", priority: 240, kind: "app" }],
    home: { order: 40, glyph: "settings", idle: "Idle", hint: "Connect FC" },
  });
  const snow = await makeTestRelease({
    id: "snow",
    name: "Snow",
    version: "2.0.0",
    preload: true,
    bin: "snow_ctl",
    menu: [{ label: "Shake / Clear snow", run: "snow_ctl", args: ["shake"], priority: 100, kind: "action" }],
    config: { enabled: { type: "bool", label: "Snow", default: true, live: true } },
  });

  const plan = await buildOverlayPlan({
    currentIndexText: existing.indexText,
    currentMenuText: existing.menuText,
    currentSettingsText: existing.settingsText,
    newItems: [analogNew, bfconfig, snow],
    firmwareVersion: "01.00.1600",
    target: "ram",
  });

  // Kept existing mods (legacy sounds + marketplace background) untouched
  assert.ok(plan.keptFiles.some((f) => f.path === "mods/sounds/sounds.so"));
  assert.ok(plan.keptFiles.some((f) => f.path === "mods/background/background.so"));
  assert.ok(plan.keptFiles.some((f) => f.path === "mods/background/release.json"));
  // Old analog files removed cleanly from keptFiles
  assert.equal(plan.keptFiles.some((f) => f.path.startsWith("mods/analog/")), false);

  // Re-parse generated index and verify id matches sorted file list
  const reparsed = parseIndex(plan.indexText);
  assert.equal(reparsed.id, plan.id);
  const expectedSeed = new TextEncoder().encode(
    reparsed.files.map((f) => `${f.path} ${f.sha256}\n`).join(""),
  );
  assert.equal((await sha256Hex(expectedSeed)).slice(0, 8), reparsed.id);

  // Preload list: core first, kept preloads next, snow & analog once, bfconfig NOT in preload
  assert.equal(reparsed.preloads[0], "lib/loader.so");
  assert.equal(reparsed.preloads[1], "core/display/display.so");
  assert.equal(reparsed.preloads[2], "core/menu/menu.so");
  assert.ok(reparsed.preloads.includes("mods/sounds/sounds.so"));
  assert.ok(reparsed.preloads.includes("mods/background/background.so"));
  assert.equal(reparsed.preloads.filter((p) => p === "mods/analog/analog.so").length, 1);
  assert.equal(reparsed.preloads.includes("mods/snow/snow.so"), true);
  assert.equal(reparsed.preloads.includes("mods/bfconfig/bfconfig.so"), false);

  // release.json written for each new mod with marketplace identity
  const relUpload = plan.uploadFiles.find((f) => f.path === "mods/bfconfig/release.json");
  assert.ok(relUpload);
  const relJson = JSON.parse(new TextDecoder().decode(relUpload.data));
  assert.equal(relJson.source, "https://github.com/kalabayevaltair/tinkerglass-mod-bfconfig");
  assert.equal(relJson.tag, "v0.2.1");

  // Menu keeps core.settings, replaces old analog.0, adds bfconfig & snow, sorted by priority
  const menuText = new TextDecoder().decode(plan.uploadFiles.find((f) => f.path === "menu").data);
  assert.ok(menuText.includes("core.settings.0\t100"));
  assert.ok(menuText.includes("snow.0\t100\tShake / Clear snow"));
  assert.ok(menuText.includes("analog.0\t200\tAnalog FPV\tField Toolkit"));
  assert.equal(menuText.includes("Old analog"), false);
  assert.ok(menuText.includes("bfconfig.0\t240\tBF Configurator"));

  // Settings keeps sounds & background, replaces old analog, adds new analog/bfconfig/snow
  const settingsText = new TextDecoder().decode(plan.uploadFiles.find((f) => f.path === "settings").data);
  assert.ok(settingsText.startsWith("tinkerglass-settings\t1\n"));
  assert.ok(settingsText.includes("mod\tsounds\tSounds"));
  assert.ok(settingsText.includes("mod\tbackground\tBackground"));
  assert.equal(settingsText.includes("old_flag"), false);
  assert.ok(settingsText.includes("bool\tanalog\trssi_alert"));
  assert.ok(settingsText.includes("home\tbfconfig\t40\tsettings"));
  assert.ok(settingsText.includes("bool\tsnow\tenabled"));
});

test("buildOverlayPlan enforces RAM size budget and 32 menu entry limit", async () => {
  const existing = await buildFakeExistingInstall({ extraMenuEntries: 30 });
  const bigSnow = await makeTestRelease({
    id: "snow",
    name: "Snow",
    version: "2.0.0",
    preload: true,
    sizePadding: 11_200_000,
    menu: [{ label: "Shake", run: "snow_ctl" }],
  });

  await assert.rejects(
    () =>
      buildOverlayPlan({
        currentIndexText: existing.indexText,
        currentMenuText: existing.menuText,
        currentSettingsText: existing.settingsText,
        newItems: [bigSnow],
        firmwareVersion: "01.00.1600",
        target: "ram",
      }),
    /Превышен лимит пунктов меню/,
  );

  const okMenuExisting = await buildFakeExistingInstall({ extraMenuEntries: 0 });
  await assert.rejects(
    () =>
      buildOverlayPlan({
        currentIndexText: okMenuExisting.indexText,
        currentMenuText: okMenuExisting.menuText,
        currentSettingsText: okMenuExisting.settingsText,
        newItems: [bigSnow],
        firmwareVersion: "01.00.1600",
        target: "ram",
      }),
    /превышает лимит RAM-режима/,
  );

  // Same oversized mod is allowed for /vendor target
  const vendorPlan = await buildOverlayPlan({
    currentIndexText: okMenuExisting.indexText,
    currentMenuText: okMenuExisting.menuText,
    currentSettingsText: okMenuExisting.settingsText,
    newItems: [bigSnow],
    firmwareVersion: "01.00.1600",
    target: "vendor",
  });
  assert.equal(vendorPlan.fitsRam, false);
});
