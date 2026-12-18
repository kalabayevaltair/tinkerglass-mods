// Browser WebUSB + ya-webadb transport for DJI Goggles 3.
// Ported from tinkerglass host/core/src/{device,selinux}.ts and host/web/src/lib/webadb.ts.
import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { ReadableStream } from "@yume-chan/stream-extra";
import { DJI_VID, FIRMWARE_MATRIX, enableAdb, firmwareFromBuild, firmwareInfo } from "./duml.js";

const FILTERS = [{ vendorId: DJI_VID }];
export const HANDSHAKE_MS = 5000;
const RC_MARK = "__tg_rc=";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const wrapRc = (cmd) => `${cmd}; echo "${RC_MARK}$?"`;

export function parseRc(raw) {
  const i = raw.lastIndexOf(RC_MARK);
  if (i < 0) return { out: raw, code: -1 };
  const code = Number.parseInt(raw.slice(i + RC_MARK.length), 10);
  return { out: raw.slice(0, i).replace(/\r/g, ""), code: Number.isNaN(code) ? -1 : code };
}

export function isWebUsbSupported() {
  return typeof navigator !== "undefined" && "usb" in navigator && typeof window !== "undefined" && window.isSecureContext;
}

function manager() {
  const m = AdbDaemonWebUsbDeviceManager.BROWSER;
  if (!m) throw new Error("WebUSB недоступен в этом браузере. Используйте Chrome, Edge или Brave по HTTPS.");
  return m;
}

export function sameUsbDevice(a, b) {
  return a === b || (!!a.serialNumber && a.vendorId === b.vendorId && a.serialNumber === b.serialNumber);
}

export async function grantedAdbDevice(expected) {
  const devices = await manager().getDevices({ filters: FILTERS });
  if (!expected) return devices[0];
  const same = devices.find((d) => d.raw === expected);
  if (same) return same;
  const matches = devices.filter((d) => sameUsbDevice(d.raw, expected));
  return matches.length === 1 ? matches[0] : undefined;
}

class HandshakeTimeout extends Error {}

async function claim(d) {
  try {
    return await d.connect();
  } catch (e) {
    if (e instanceof AdbDaemonWebUsbDevice.DeviceBusyError) {
      throw new Error(
        "ADB-интерфейс очков занят другой программой. Закройте её и попробуйте снова:\n" +
        "• локальный adb-сервер на ПК: выполните adb kill-server\n" +
        "• другую вкладку с tinkerglass.org / dev.tinkerglass.org",
      );
    }
    throw e;
  }
}

async function handshake(d, connection) {
  const auth = AdbDaemonTransport.authenticate({
    serial: d.serial,
    connection,
    credentialStore: new AdbWebCredentialStore("tinkerglass-mods"),
  });
  auth.catch(() => {});
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new HandshakeTimeout()), HANDSHAKE_MS);
  });
  try {
    return new Adb(await Promise.race([auth, late]));
  } finally {
    clearTimeout(timer);
  }
}

async function openAdb(d) {
  try {
    return await handshake(d, await claim(d));
  } catch (e) {
    if (!(e instanceof HandshakeTimeout)) throw e;
  }
  await d.raw.close().catch(() => {});
  const connection = await claim(d);
  await d.raw.clearHalt("in", connection.inEndpoint.endpointNumber);
  await d.raw.clearHalt("out", connection.outEndpoint.endpointNumber);
  try {
    return await handshake(d, connection);
  } catch (e) {
    if (!(e instanceof HandshakeTimeout)) throw e;
    await d.raw.close().catch(() => {});
    throw new Error("ADB на очках не отвечает. Переподключите USB-кабель и нажмите «Подключить» снова.");
  }
}

export async function selinuxMode(dev) {
  let denied = false;
  for (let i = 0; i < 3; i++) {
    const r = await dev.sh("getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1");
    const t = r.out.trim();
    if (/^permissive$/i.test(t) || t === "0") return "Permissive";
    if (/^enforcing$/i.test(t) || t === "1") return "Enforcing";
    if (/permission denied/i.test(t)) denied = true;
  }
  return denied ? "Enforcing" : "unknown";
}

function devmemScript(fw) {
  const addrs = fw.selinuxState.join(" ");
  const sigs = FIRMWARE_MATRIX.selinuxSignature.join("|");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${sigs}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

export async function ensurePermissive(dev) {
  const buildProp = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  const fw = firmwareInfo(firmwareFromBuild(buildProp));
  let permissive = (await selinuxMode(dev)) === "Permissive";
  if (!permissive) {
    await dev.sh(devmemScript(fw));
    let mode = "unknown";
    for (let i = 0; i < 30; i++) {
      mode = await selinuxMode(dev).catch(() => "unknown");
      if (mode === "Permissive") break;
      await sleep(200);
    }
    permissive = mode === "Permissive";
  }
  dev.firmware = fw;
  dev.permissive = permissive;
}

export class WebAdbDevice {
  constructor(adb, serial, usb) {
    this.adb = adb;
    this.serial = serial;
    this.usb = usb;
    this.label = `USB ${serial}`;
    this.firmware = undefined;
    this.permissive = false;
  }

  static async connect(pick, expected) {
    let d = await grantedAdbDevice(expected);
    if (!d && pick && !expected) d = await manager().requestDevice({ filters: FILTERS });
    if (!d) throw new Error(expected ? "Подключённые очки не находятся в режиме ADB." : "Очки в режиме ADB не найдены.");
    const dev = new WebAdbDevice(await openAdb(d), d.serial, d.raw);
    try {
      await ensurePermissive(dev);
    } catch (e) {
      await dev.close();
      throw e;
    }
    return dev;
  }

  async sh(cmd) {
    return parseRc(await this.adb.subprocess.noneProtocol.spawnWaitText(wrapRc(cmd)));
  }

  async shOk(cmd) {
    const r = await this.sh(cmd);
    if (r.code !== 0) {
      throw new Error(`Команда \`${cmd.slice(0, 80)}\` завершилась с кодом ${r.code}: ${r.out.trim().slice(-400)}`);
    }
    return r.out;
  }

  async push(path, data, mode = 0o644) {
    const sync = await this.adb.sync();
    try {
      await sync.write({
        filename: path,
        file: new ReadableStream({
          start(c) {
            c.enqueue(data);
            c.close();
          },
        }),
        permission: mode,
      });
    } finally {
      await sync.dispose();
    }
  }

  async pull(path, max = 33_554_432) {
    const sync = await this.adb.sync();
    try {
      const reader = sync.read(path).getReader();
      const parts = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) throw new Error(`Файл ${path} превышает допустимый размер (${max} Б)`);
        parts.push(value);
      }
      const out = new Uint8Array(size);
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    } finally {
      await sync.dispose();
    }
  }

  async pullText(path, max = 4 * 1024 * 1024) {
    const bytes = await this.pull(path, max);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  reconnect() {
    return (this._reconnecting ??= this._reopen().finally(() => {
      this._reconnecting = undefined;
    }));
  }

  async _reopen() {
    this.permissive = false;
    this.firmware = undefined;
    try { await this.adb.close(); } catch { /* already closed */ }
    let last = new Error("Очки не вернулись на USB после переключения.");
    for (let i = 0; i < 12; i++) {
      const d = await grantedAdbDevice(this.usb);
      if (d) {
        try {
          this.adb = await openAdb(d);
          this.usb = d.raw;
        } catch (e) {
          last = e;
          await sleep(1000);
          continue;
        }
        try {
          await ensurePermissive(this);
          return;
        } catch (e) {
          last = e;
          await this.close();
        }
      }
      await sleep(1000);
    }
    throw last;
  }

  async close() {
    try { await this.adb.close(); } catch { /* ignore */ }
  }
}

export class NeedSecondClickError extends Error {
  constructor() {
    super("ADB включён. Нажмите «Подключить очки» ещё раз и выберите очки в окне браузера.");
    this.name = "NeedSecondClickError";
  }
}

export async function connectGoggles({ log = () => {}, pickAdbOnly = false } = {}) {
  if (!isWebUsbSupported()) {
    throw new Error("WebUSB недоступен. Откройте страницу в Chrome, Edge или Brave (по HTTPS).");
  }
  if (pickAdbOnly) {
    const dev = await WebAdbDevice.connect(true);
    log(`Подключено (${dev.label}, fw ${dev.firmware?.version ?? "?"})`);
    return dev;
  }
  if (await grantedAdbDevice()) {
    const dev = await WebAdbDevice.connect(false);
    log(`Подключено (${dev.label}, fw ${dev.firmware?.version ?? "?"})`);
    return dev;
  }
  const r = await enableAdb(navigator.usb, { log });
  if (r.alreadyEnabled) {
    const dev = await WebAdbDevice.connect(false);
    log(`Подключено (${dev.label}, fw ${dev.firmware?.version ?? "?"})`);
    return dev;
  }
  log("Ожидание появления ADB-устройства…");
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    try {
      if (await grantedAdbDevice()) {
        const dev = await WebAdbDevice.connect(false);
        log(`Подключено (${dev.label}, fw ${dev.firmware?.version ?? "?"})`);
        return dev;
      }
    } catch {
      /* re-enumerating */
    }
  }
  throw new NeedSecondClickError();
}
