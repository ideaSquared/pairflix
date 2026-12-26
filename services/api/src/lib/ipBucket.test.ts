import { describe, expect, it } from 'vitest';
import { ipBucket } from './ipBucket';

describe('ipBucket', () => {
  it('keeps an IPv4 address whole', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
  });

  it.each([
    ['full form', '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'],
    ['no leading zeros', '2001:db8:1:2:1:2:3:4'],
    ['compressed host part', '2001:db8:1:2::1'],
    ['compressed to the end', '2001:db8:1:2::'],
    ['upper case', '2001:DB8:1:2::ABCD'],
    ['dotted IPv4 tail', '2001:db8:1:2::192.0.2.1'],
  ])('buckets an IPv6 address by its /64 (%s)', (_label, ip) => {
    expect(ipBucket(ip)).toBe('2001:db8:1:2::/64');
  });

  it('expands a "::" that falls inside the /64 prefix', () => {
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('2001:db8::5:1:2:3:4')).toBe('2001:db8:0:5::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
  });

  it('keeps neighbouring /64s apart', () => {
    expect(ipBucket('2001:db8:1:2::1')).not.toBe(ipBucket('2001:db8:1:3::1'));
  });

  it.each([
    '::ffff:203.0.113.7',
    '::FFFF:cb00:7107',
    '0:0:0:0:0:ffff:cb00:7107',
  ])('treats the IPv4-mapped address %s as its IPv4 address', ip => {
    expect(ipBucket(ip)).toBe('203.0.113.7');
  });

  it.each([
    '2001:db8',
    '1:2:3:4:5:6:7:8:9',
    '1::2::3',
    '2001:db8::zzzz',
    '::1.2.3',
  ])(
    'returns a malformed address unchanged, so it still has a budget (%s)',
    ip => {
      expect(ipBucket(ip)).toBe(ip);
    }
  );
});
