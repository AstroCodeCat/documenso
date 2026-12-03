import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractRequestMetadata } from './extract-request-metadata';
import { getIpAddress } from './get-ip-address';

const PROXY_IP = '172.71.0.1';
const VISITOR_IP = '203.0.113.7';

const createRequest = (headers: Record<string, string>) => new Request('https://example.com', { headers });

describe('getIpAddress', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, '', 'false', '1', 'TRUE'])('ignores CF-Connecting-IP when the flag is %j', (flag) => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', flag);

    const request = createRequest({ 'x-forwarded-for': PROXY_IP, 'cf-connecting-ip': VISITOR_IP });

    expect(getIpAddress(request)).toBe(PROXY_IP);
    expect(extractRequestMetadata(request).ipAddress).toBe(PROXY_IP);
  });

  it.each([
    VISITOR_IP,
    '2001:db8::7',
    '2001:0db8:0000:0000:0000:ff00:0042:8329',
  ])('prefers CF-Connecting-IP %s when the flag is enabled', (visitorIp) => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', 'true');

    const request = createRequest({
      'x-forwarded-for': PROXY_IP,
      'x-real-ip': PROXY_IP,
      'cf-connecting-ip': visitorIp,
    });

    expect(getIpAddress(request)).toBe(visitorIp);
    expect(extractRequestMetadata(request).ipAddress).toBe(visitorIp);
  });

  it.each([
    '',
    'not-an-ip',
    '999.0.0.1',
    `${VISITOR_IP}:443`,
    `${VISITOR_IP}, 198.51.100.9`,
    `${VISITOR_IP}<script>`,
  ])('falls back when the trusted CF-Connecting-IP is malformed: %j', (malformedIp) => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', 'true');

    const request = createRequest({ 'x-forwarded-for': `${PROXY_IP}, 10.0.0.1`, 'cf-connecting-ip': malformedIp });

    expect(getIpAddress(request)).toBe(PROXY_IP);
  });

  it('keeps the upstream order when the flag is unset and only CF-Connecting-IP is present', () => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', undefined);

    expect(getIpAddress(createRequest({ 'cf-connecting-ip': VISITOR_IP }))).toBe(VISITOR_IP);
    expect(getIpAddress(createRequest({ 'x-real-ip': PROXY_IP, 'cf-connecting-ip': VISITOR_IP }))).toBe(PROXY_IP);
  });

  it('uses CF-Connecting-IP when the flag is enabled and it is the only header', () => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', 'true');

    expect(getIpAddress(createRequest({ 'cf-connecting-ip': '2001:db8::7' }))).toBe('2001:db8::7');
  });

  it('falls back when the flag is enabled but the request did not come through Cloudflare', () => {
    vi.stubEnv('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP', 'true');

    expect(getIpAddress(createRequest({ 'x-forwarded-for': '10.10.0.5' }))).toBe('10.10.0.5');
    expect(getIpAddress(createRequest({ 'x-real-ip': '10.10.0.5' }))).toBe('10.10.0.5');
    expect(() => getIpAddress(createRequest({}))).toThrow('No IP address found');
  });
});
