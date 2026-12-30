import { BlockList, isIP } from 'node:net';

/** What is not for the public Internet, according to the IANA registry of special addresses. */
const SPECIAL_IPV4 = [
  '0.0.0.0/8', // This network
  '10.0.0.0/8', // Private
  '100.64.0.0/10', // Shared by the customers of a provider
  '127.0.0.0/8', // Loopback
  '169.254.0.0/16', // Link-local, with the metadata of most clouds
  '172.16.0.0/12', // Private
  '192.0.0.0/24', // Protocol assignments
  '192.0.2.0/24', // Documentation
  '192.88.99.0/24', // Relays of 6to4
  '192.168.0.0/16', // Private
  '198.18.0.0/15', // Benchmarks
  '198.51.100.0/24', // Documentation
  '203.0.113.0/24', // Documentation
  '224.0.0.0/3', // Multicast, reserved and broadcast
  '168.63.129.16/32', // In the public range, but Azure uses it for the services of the host of a virtual machine
];

/** The only range with global unicast addresses. It leaves out those that contain an IPv4 address, except for the next. */
const GLOBAL_IPV6 = '2000::/3';

/** What is special within that range. */
const SPECIAL_IPV6 = [
  '2001::/23', // Protocol assignments, with the IPv4 addresses of Teredo
  '2001:db8::/32', // Documentation
  '2002::/16', // IPv4 addresses of 6to4
  '3fff::/20', // Documentation
];

const special = makeBlockList(SPECIAL_IPV4, SPECIAL_IPV6);
const global = makeBlockList([], [GLOBAL_IPV6]);

/** Returns whether an IP address is a unicast one of the public Internet, instead of one in the network of the node. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !special.check(address, 'ipv4');
    case 6:
      return global.check(address, 'ipv6') && !special.check(address, 'ipv6');
    default:
      return false;
  }
}

function makeBlockList(ipv4: string[], ipv6: string[]): BlockList {
  const list = new BlockList();
  const add = (subnet: string, family: 'ipv4' | 'ipv6') => {
    const [network, prefix] = subnet.split('/');
    list.addSubnet(network, Number(prefix), family);
  };
  ipv4.forEach(subnet => add(subnet, 'ipv4'));
  ipv6.forEach(subnet => add(subnet, 'ipv6'));
  return list;
}
