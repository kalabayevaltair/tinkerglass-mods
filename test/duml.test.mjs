import assert from "node:assert/strict";
import { test } from "node:test";
import {
  crc8,
  crc16,
  enablePlan,
  firmwareFromBuild,
  firmwareInfo,
  frame,
  parseHandshake,
} from "../src/duml.js";

test("DUML framing produces valid 0x55 header, crc8, and crc16", () => {
  const pkt = frame([0x2a, 0x1f, 0x10, 0x27, 0x40, 0x00, 0x01]);
  assert.equal(pkt[0], 0x55);
  assert.equal(pkt[1], pkt.length);
  assert.equal(pkt[3], crc8(pkt.subarray(0, 3)));
  const c16 = crc16(pkt.subarray(0, pkt.length - 2));
  assert.equal(pkt[pkt.length - 2], c16 & 0xff);
  assert.equal(pkt[pkt.length - 1], c16 >> 8);
});

test("enablePlan builds handshake + enable + scan candidates", () => {
  const plan = enablePlan(100, [100, 101, 102]);
  assert.equal(plan.initCount, 4);
  assert.equal(plan.handshake.length, 28);
  assert.equal(plan.enable[10], 100);
  assert.deepEqual(
    plan.candidates.map((p) => p[10]),
    [101, 102],
  );
  assert.equal(plan.ports[0].iface, 4);
});

test("parseHandshake extracts device id and formal firmware version from DUML frames", () => {
  const xml = '<dji><device id="zv902"><firmware formal="01.00.1600"/></device></dji>';
  const payload = [...new TextEncoder().encode(xml)];
  const chunk1 = frame([0x1b, 0x2a, 0x01, 0x00, 0x00, 0x00, 0x4f, ...payload.slice(0, 30)]);
  const chunk2 = frame([0x1b, 0x2a, 0x02, 0x00, 0x00, 0x00, 0x4f, ...payload.slice(30)]);
  const blob = new Uint8Array(chunk1.length + chunk2.length);
  blob.set(chunk1, 0);
  blob.set(chunk2, chunk1.length);

  const hs = parseHandshake(blob);
  assert.equal(hs.ok, true);
  assert.equal(hs.device, "zv902");
  assert.equal(hs.firmware, "01.00.1600");
});

test("firmware lookup maps ro.dji.build.version 10.00.67.17 to 01.00.1600", () => {
  const formal = firmwareFromBuild("10.00.67.17|38460");
  assert.equal(formal, "01.00.1600");
  const info = firmwareInfo(formal);
  assert.equal(info.status, "supported");
  assert.equal(info.bootStart, true);
});
