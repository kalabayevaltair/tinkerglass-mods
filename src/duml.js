// DUML framing, ADB-enable protocol, and DJI Goggles 3 firmware matrix.
// Ported from tinkerglass host/core/src/{contract,duml,usb}.ts.

export const DJI_VID = 0x2ca3;
export const PLATFORM_ID = "zv902";

export const FIRMWARE_MATRIX = {
  latest: "01.00.1600",
  selinuxState: ["0x17b6648", "0x17e6888"],
  selinuxEnforceOffset: 1,
  selinuxSignature: ["0x01000100", "0x01000000"],
  adbCmdId: 100,
  scanCmdIds: [100, 101, 102, 99, 103, 96, 97, 98, 104, 105, 106, 107, 108, 109, 110, 111],
  firmware: {
    "01.00.1600": { status: "supported", build: "10.00.67.17", bootStart: true },
    "01.00.1500": { status: "untested", bootStart: false },
    "01.00.0900": { status: "untested", bootStart: false },
  },
};

export function firmwareInfo(version) {
  const entry = version ? FIRMWARE_MATRIX.firmware[version] : undefined;
  return {
    version: version ?? null,
    status: entry ? (entry.status === "supported" ? "supported" : "untested") : "unknown",
    latest: FIRMWARE_MATRIX.latest,
    adbCmdId: FIRMWARE_MATRIX.adbCmdId,
    selinuxState: FIRMWARE_MATRIX.selinuxState,
    selinuxEnforceOffset: FIRMWARE_MATRIX.selinuxEnforceOffset,
    bootStart: entry?.bootStart === true,
  };
}

export function firmwareFromBuild(build) {
  const target = String(build || "").split("|")[0].trim();
  for (const [formal, entry] of Object.entries(FIRMWARE_MATRIX.firmware)) {
    if (entry.build && entry.build === target) return formal;
  }
  return null;
}

const T8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8c : c >>> 1;
    t[i] = c;
  }
  return t;
})();

const T16 = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
    t[i] = c;
  }
  return t;
})();

export const HOST = 0x2a;
export const WMS = 0x1b;
export const CMDSET_WMS = 0x07;

export function crc8(data) {
  let c = 0x77;
  for (const b of data) c = T8[(c ^ b) & 0xff];
  return c;
}

export function crc16(data) {
  let c = 0x3692;
  for (const b of data) c = (T16[(c ^ b) & 0xff] ^ (c >>> 8)) & 0xffff;
  return c;
}

export function frame(body) {
  const n = body.length + 6;
  const out = new Uint8Array(n);
  out[0] = 0x55;
  out[1] = n & 0xff;
  out[2] = ((n >> 8) & 3) | 4;
  out[3] = crc8(out.subarray(0, 3));
  out.set(body, 4);
  const c = crc16(out.subarray(0, n - 2));
  out[n - 2] = c & 0xff;
  out[n - 1] = c >> 8;
  return out;
}

export function makePkt(dst, cmdSet, cmdId, payload, ack, seq) {
  return frame([HOST, dst, seq & 0xff, (seq >> 8) & 0xff, ack, cmdSet, cmdId, ...payload]);
}

export function enablePlan(cmdId, scanIds = []) {
  const init = [
    [0x2a, 0x1f, 0x10, 0x27, 0x40, 0x00, 0x01],
    [0x2a, 0x5c, 0x11, 0x27, 0x40, 0x00, 0x51, 0x04],
    [0x2a, 0x9c, 0x12, 0x27, 0x42, 0x00, 0x32, 0x00],
    [0x2a, 0x9c, 0x13, 0x27, 0x42, 0x00, 0x32, 0x31, 0x31, 0x00, 0x00, 0x00],
  ];
  const handshake = init.map((b) => frame(b));
  for (let i = 0; i < 24; i++) {
    handshake.push(frame([0x2a, 0xbc, 0x14 + i, 0x27, 0x40, 0x00, 0x4f, 0x01, 0x00, i, 0x00, 0x00, 0xe8, 0x03, 0x00, 0x00]));
  }
  return {
    handshake,
    initCount: init.length,
    enable: makePkt(WMS, CMDSET_WMS, cmdId, [0x01], 0x40, 0x2711),
    candidates: scanIds.filter((c) => c !== cmdId).map((c, i) => makePkt(WMS, CMDSET_WMS, c, [0x01], 0x40, 0x2712 + i)),
    expect: "</dji>",
    ports: [
      { iface: 4, epOut: 4, epIn: 5 },
      { iface: 1, epOut: 1, epIn: 1 },
    ],
  };
}

export function reassemble(blob) {
  let out = "";
  let i = 0;
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 6 || i + len > blob.length) { i++; continue; }
    if (len < 13) { i += len; continue; }
    for (let j = i + 11; j < i + len - 2; j++) {
      out += blob[j] >= 0x20 && blob[j] < 0x7f ? String.fromCharCode(blob[j]) : " ";
    }
    i += len;
  }
  return out;
}

function attr(s, key) {
  const i = s.indexOf(key);
  if (i < 0) return undefined;
  const rest = s.slice(i + key.length);
  const end = rest.indexOf('"');
  return end < 0 ? undefined : rest.slice(0, end).trim() || undefined;
}

export function parseHandshake(blob) {
  const latin = Array.from(blob, (b) => String.fromCharCode(b)).join("");
  for (const src of [reassemble(blob), latin]) {
    const device = attr(src, 'id="');
    const fw = attr(src, 'formal="') ?? attr(src, 'version="');
    if (device || fw) {
      return { device, firmware: fw, ok: latin.includes("</dji>") || src.includes("</dji>") };
    }
  }
  return { ok: latin.includes("</dji>") };
}

export class UsbClaimError extends Error {
  constructor(reason) {
    super(
      `Не удалось захватить USB-интерфейс DUML${reason ? ` (${reason})` : ""}. ` +
      "На Windows для Interface 4 нужен драйвер WinUSB (Zadig), на Linux — udev-правило для 2ca3, " +
      "либо закройте другие программы/вкладки (adb kill-server, DJI Assistant, tinkerglass.org).",
    );
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

export function adbInterfacePresent(d) {
  for (const intf of d.configuration?.interfaces ?? []) {
    for (const alt of intf.alternates) {
      if (alt.interfaceClass === 0xff && alt.interfaceSubclass === 0x42 && alt.interfaceProtocol === 0x01) {
        return true;
      }
    }
  }
  return false;
}

export function resolvePipes(d, ports) {
  const pipes = [];
  const add = (p) => { if (!pipes.some((q) => q.iface === p.iface)) pipes.push(p); };
  const bulk = (alt, dir) => alt.endpoints.find((e) => e.direction === dir && e.type === "bulk")?.endpointNumber;
  for (const p of ports) {
    const intf = d.configuration?.interfaces.find((i) => i.interfaceNumber === p.iface);
    const alt = intf?.alternates[0];
    const o = alt && bulk(alt, "out");
    const i = alt && bulk(alt, "in");
    if (alt?.interfaceClass === 0xff && o !== undefined && i !== undefined) {
      add({ iface: p.iface, epOut: o, epIn: i });
      continue;
    }
    let found;
    outer: for (const x of d.configuration?.interfaces ?? []) {
      for (const a of x.alternates) {
        const outs = a.endpoints.filter((e) => e.direction === "out").map((e) => e.endpointNumber);
        const ins = a.endpoints.filter((e) => e.direction === "in").map((e) => e.endpointNumber);
        if (outs.includes(p.epOut) && ins.includes(p.epIn)) {
          found = { iface: x.interfaceNumber, epOut: p.epOut, epIn: p.epIn };
          break outer;
        }
      }
    }
    add(found ?? { iface: p.iface, epOut: p.epOut, epIn: p.epIn });
  }
  return pipes;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function handshake(d, pipe, packets, initCount) {
  const chunks = [];
  let done = false;
  let reading = true;
  const seen = () => new TextDecoder("latin1").decode(concat(chunks)).includes("</dji>");
  const reader = (async () => {
    while (reading) {
      try {
        const r = await d.transferIn(pipe.epIn, 1024);
        if (r.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (seen()) {
            done = true;
            reading = false;
          }
        }
      } catch {
        break;
      }
    }
  })();
  for (let i = 0; i < packets.length && !done; i++) {
    try { await d.transferOut(pipe.epOut, packets[i]); } catch { break; }
    await sleep(i < initCount ? 50 : 60);
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50);
  reading = false;
  void reader;
  return concat(chunks);
}

async function sendUntilGone(usb, d, pipe, pkts, waitMs) {
  let gone = false;
  const onDisc = (e) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    await sleep(200);
    for (const pkt of pkts) {
      try { await d.transferOut(pipe.epOut, pkt); } catch { return pkt[10]; }
      const end = Date.now() + (pkts.length === 1 ? waitMs : 200);
      while (!gone && Date.now() < end) await sleep(100);
      if (gone) return pkt[10];
    }
    return null;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

export async function enableAdb(usb, opts = {}) {
  const log = opts.log ?? (() => {});
  const d = opts.pick
    ? await opts.pick()
    : await usb.requestDevice({ filters: [{ vendorId: DJI_VID }] });
  log(`Открытие ${d.productName || "DJI Goggles"}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB уже включён на очках.");
    return { alreadyEnabled: true, firmware: firmwareInfo(null), deviceName: d.productName };
  }

  const probe = enablePlan(FIRMWARE_MATRIX.adbCmdId, []);
  let live;
  let fwVersion;
  let claimed = 0;
  let claimErr;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try {
      await d.claimInterface(pipe.iface);
    } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("DUML handshake…");
    const hs = parseHandshake(await handshake(d, pipe, probe.handshake, probe.initCount));
    fwVersion ??= hs.firmware;
    if (hs.ok) {
      live = pipe;
      break;
    }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("Очки не ответили на DUML-интерфейсе — проверьте кабель и питание очков.");
  }
  const fw = firmwareInfo(fwVersion ?? null);
  log(`Прошивка очков: ${fw.version ?? "неизвестна"} (${fw.status})`);
  if (opts.confirmFirmware && !(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("Подключение отменено пользователем.");
  }

  const plan = enablePlan(fw.adbCmdId, opts.allowScan ? FIRMWARE_MATRIX.scanCmdIds : []);
  log(`Включение ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
  let cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
  if (cmdId === null && opts.allowScan && plan.candidates.length) {
    log("Перебор альтернативных cmd_id…");
    cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("Очки не переключились в режим ADB.");
  log(`ADB включён (cmd_id 0x${cmdId.toString(16)}), ожидание переподключения (~5 с)…`);
  return { alreadyEnabled: false, firmware: fw, deviceName: d.productName, cmdId };
}
