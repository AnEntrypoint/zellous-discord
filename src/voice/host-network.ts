import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

export interface HostFamilies {
  ipv4: boolean;
  ipv6: boolean;
}

export function hostFamilies(interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): HostFamilies {
  const found = Object.values(interfaces).flatMap((list) => list ?? []).filter((entry) => !entry.internal);
  return {
    ipv4: found.some((entry) => entry.family === "IPv4"),
    ipv6: found.some((entry) => entry.family === "IPv6" && !entry.address.toLowerCase().startsWith("fe80:") && !entry.address.toLowerCase().startsWith("fc") && !entry.address.toLowerCase().startsWith("fd"))
  };
}
