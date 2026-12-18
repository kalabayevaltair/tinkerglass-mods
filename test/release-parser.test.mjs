import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import {
  checkCompatibility,
  parseModReleaseZip,
  sdkCompatible,
  sha256Hex,
  supportsFirmware,
} from "../src/release-parser.js";

async function makeValidZip({
  id = "snow",
  version = "2.0.0",
  sdk = "1.1.0",
  sdkRange = "^1.0.0",
  platformRange = "1.0.1600",
  requires = { "core.display": "^1.0.0" },
  extraZipEntries = {},
  tamperFileBytes = false,
} = {}) {
  const soBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]);
  const binBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 9, 8, 7, 6]);
  const soPath = `mods/${id}/${id}.so`;
  const binPath = `mods/${id}/bin/${id}_ctl`;

  const manifest = {
    schema: 3,
    id,
    name: "Snow",
    version,
    summary: "Snow mod",
    sdk: sdkRange,
    platforms: { zv902: platformRange },
    requires,
    build: {
      preload: { src: [`${id}.c`] },
      bins: { [`${id}_ctl`]: { src: [`${id}_ctl.c`] } },
    },
  };

  const meta = {
    schema: 1,
    sdk,
    manifest,
    files: [
      { path: soPath, size: soBytes.length, sha256: await sha256Hex(soBytes), mode: "0644", label: "lib" },
      { path: binPath, size: binBytes.length, sha256: await sha256Hex(binBytes), mode: "0755", label: "exec" },
    ],
  };

  const entries = {
    "release.json": strToU8(JSON.stringify(meta)),
    [`files/${soPath}`]: tamperFileBytes ? new Uint8Array([0, 1, 2, 3]) : soBytes,
    [`files/${binPath}`]: binBytes,
    ...extraZipEntries,
  };
  return zipSync(entries, { level: 0 });
}

test("parseModReleaseZip accepts valid archive and verifies sha256 + tag", async () => {
  const zip = await makeValidZip();
  const sha = await sha256Hex(zip);
  const parsed = await parseModReleaseZip(zip, sha, "v2.0.0");
  assert.equal(parsed.manifest.id, "snow");
  assert.equal(parsed.manifest.version, "2.0.0");
  assert.equal(parsed.files.size, 2);
});

test("parseModReleaseZip rejects archive digest mismatch, tag mismatch, path traversal, and file tampering", async () => {
  const zip = await makeValidZip();
  const sha = await sha256Hex(zip);

  await assert.rejects(() => parseModReleaseZip(zip, "0".repeat(64), "v2.0.0"), /SHA-256/);
  await assert.rejects(() => parseModReleaseZip(zip, sha, "v9.9.9"), /Тег релиза/);

  const badPathZip = await makeValidZip({ extraZipEntries: { "../evil": strToU8("x") } });
  await assert.rejects(() => parseModReleaseZip(badPathZip), /Недопустимый путь/);

  const tamperedZip = await makeValidZip({ tamperFileBytes: true });
  await assert.rejects(() => parseModReleaseZip(tamperedZip), /контрольной суммы/);
});

test("SDK and firmware compatibility checks match tinkerglass rules", async () => {
  assert.equal(sdkCompatible("1.1.0", "1.1.0"), true);
  assert.equal(sdkCompatible("1.1.0", "1.5.0"), true);
  assert.equal(sdkCompatible("1.2.0", "1.1.0"), false);
  assert.equal(sdkCompatible("2.0.0", "1.5.0"), false);

  const zip = await makeValidZip();
  const release = await parseModReleaseZip(zip);
  assert.equal(supportsFirmware(release.manifest, "01.00.1600"), true);
  assert.equal(supportsFirmware(release.manifest, "01.00.1500"), false);

  const allModsMap = new Map([["core.display", "1.0.0"], ["snow", "2.0.0"]]);
  assert.doesNotThrow(() =>
    checkCompatibility({ release, deviceSdk: "1.5.0", firmwareVersion: "01.00.1600", allModsMap }),
  );
  assert.throws(
    () => checkCompatibility({ release, deviceSdk: "1.5.0", firmwareVersion: "01.00.1500", allModsMap }),
    /несовместим с прошивкой/,
  );
  assert.throws(
    () => checkCompatibility({ release, deviceSdk: "1.0.0", firmwareVersion: "01.00.1600", allModsMap }),
    /несовместимым с SDK/,
  );
  assert.throws(
    () =>
      checkCompatibility({
        release,
        deviceSdk: "1.5.0",
        firmwareVersion: "01.00.1600",
        allModsMap: new Map([["snow", "2.0.0"]]),
      }),
    /core\.display/,
  );
});
