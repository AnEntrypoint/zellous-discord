import assert from "node:assert/strict";
import test from "node:test";
import type { NetworkInterfaceInfo } from "node:os";
import { hostFamilies } from "../../src/voice/host-network.js";

const entry = (family: "IPv4" | "IPv6", address: string, internal = false) => ({ family, address, internal }) as NetworkInterfaceInfo;

test("a host with only loopback and a link-local v6 address offers no v6", () => {
  assert.deepEqual(hostFamilies({ lo: [entry("IPv4", "127.0.0.1", true), entry("IPv6", "::1", true)], eth0: [entry("IPv4", "10.0.0.5"), entry("IPv6", "fe80::1")] }), { ipv4: true, ipv6: false });
});

test("a global v6 address makes the host offer v6", () => {
  assert.deepEqual(hostFamilies({ eth0: [entry("IPv4", "10.0.0.5"), entry("IPv6", "2001:db8::5")] }), { ipv4: true, ipv6: true });
});

test("a v6-only host and a unique-local address", () => {
  assert.deepEqual(hostFamilies({ eth0: [entry("IPv6", "2001:db8::5")] }), { ipv4: false, ipv6: true });
  assert.deepEqual(hostFamilies({ eth0: [entry("IPv6", "fd00::5")] }), { ipv4: false, ipv6: false });
});
