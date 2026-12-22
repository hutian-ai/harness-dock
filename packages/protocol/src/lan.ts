import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

/** Internal capability on inventory and manifest reads. Never persist the offer. */
export interface LanOffer {
  version: 1;
  nodeId: string;
  daemonId: string;
  device: string;
  host: string;
  port: number;
  key: string;
}
const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);

function interfaces() {
  return Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).filter(
      (v) =>
        v.family === "IPv4" &&
        !v.internal &&
        v.cidr &&
        privateAddresses.check(v.address),
    ),
  );
}

export function lanAddresses() {
  return interfaces()
    .slice(0, 8)
    .map((v) => v.address);
}

/** Both ends independently require an on-link IPv4 unicast address, never a hostname. */
export function lanPair(addresses: unknown, bind?: string) {
  if (!Array.isArray(addresses) || addresses.length > 8) return;
  const local = interfaces();
  for (const remote of addresses) {
    if (
      typeof remote !== "string" ||
      !isIPv4(remote) ||
      !privateAddresses.check(remote) ||
      local.some((v) => v.address === remote)
    )
      continue;
    for (const v of local) {
      if (bind !== undefined && v.address !== bind) continue;
      const prefix = Number(v.cidr!.split("/")[1]);
      if (prefix < 8 || prefix > 30) continue;
      const subnet = new BlockList();
      subnet.addSubnet(v.address, prefix);
      if (!subnet.check(remote)) continue;
      const mask = 0xffffffff >>> prefix;
      const host =
        remote.split(".").reduce((ip, n) => (ip << 8) | Number(n), 0) & mask;
      if (host && host !== mask) return { local: v.address, remote };
    }
  }
}
