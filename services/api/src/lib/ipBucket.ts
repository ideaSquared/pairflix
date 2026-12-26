const IPV6_GROUPS = 8;
const HEX_GROUP = /^[0-9a-f]{1,4}$/;
const DOTTED_TAIL = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Rewrites a trailing dotted IPv4 part (`::ffff:192.0.2.1`) as the two hex groups it stands for. */
const dottedTailToHex = (ip: string): string => {
  const match = DOTTED_TAIL.exec(ip);
  if (!match) return ip;
  const [a = 0, b = 0, c = 0, d = 0] = match.slice(2).map(Number);
  return `${match[1]}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
};

const splitGroups = (part: string): string[] =>
  part === '' ? [] : part.split(':');

/** The address's eight 16-bit groups, or null when it is not a well-formed IPv6 address. */
const parseIpv6 = (ip: string): number[] | null => {
  const halves = dottedTailToHex(ip.toLowerCase()).split('::');
  if (halves.length > 2) return null;
  const head = splitGroups(halves[0] ?? '');
  const tail = splitGroups(halves[1] ?? '');
  const missing = IPV6_GROUPS - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const groups = [
    ...head,
    ...Array.from({ length: missing }, () => '0'),
    ...tail,
  ];
  return groups.every(group => HEX_GROUP.test(group))
    ? groups.map(group => parseInt(group, 16))
    : null;
};

const isIpv4Mapped = (groups: number[]): boolean =>
  groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff;

/**
 * The part of a client address that identifies one network customer, for rate-limit keys. IPv4 is
 * the whole address. IPv6 is the /64: that is the smallest block a customer is given, so one device
 * can use any address in it. An IPv4-mapped IPv6 address is the IPv4 address inside it. Anything
 * unparseable is returned unchanged, so it is still limited.
 */
export const ipBucket = (ip: string): string => {
  if (!ip.includes(':')) return ip;
  const groups = parseIpv6(ip);
  if (!groups) return ip;
  if (isIpv4Mapped(groups)) {
    return groups
      .slice(6)
      .flatMap(group => [group >> 8, group & 0xff])
      .join('.');
  }
  const prefix = groups.slice(0, 4).map(group => group.toString(16));
  return `${prefix.join(':')}::/64`;
};
