import { z } from 'zod';

import { env } from '../utils/env';

const ZIpSchema = z.string().ip();

export const getIpAddress = (req: Request) => {
  const trustedCfConnectingIp = getTrustedCfConnectingIp(req);

  if (trustedCfConnectingIp) {
    return trustedCfConnectingIp;
  }

  // Check for forwarded headers first (common in proxy setups)
  const forwarded = req.headers.get('x-forwarded-for');

  if (forwarded) {
    // x-forwarded-for can contain multiple IPs, take the first one
    return forwarded.split(',')[0].trim();
  }

  // Check for real IP header (used by some proxies)
  const realIp = req.headers.get('x-real-ip');

  if (realIp) {
    return realIp;
  }

  // Check for client IP header
  const clientIp = req.headers.get('x-client-ip');

  if (clientIp) {
    return clientIp;
  }

  // Check for CF-Connecting-IP (Cloudflare)
  const cfConnectingIp = req.headers.get('cf-connecting-ip');

  if (cfConnectingIp) {
    return cfConnectingIp;
  }

  // Check for True-Client-IP (Akamai and Cloudflare)
  const trueClientIp = req.headers.get('true-client-ip');

  if (trueClientIp) {
    return trueClientIp;
  }

  throw new Error('No IP address found');
};

/**
 * Returns the visitor IP from `CF-Connecting-IP` when, and only when,
 * `NEXT_PRIVATE_TRUST_CF_CONNECTING_IP` is exactly `"true"` and the header holds a
 * single valid IPv4 or IPv6 address. Otherwise returns `undefined` and the caller
 * falls back to the upstream header order, so behaviour is unchanged when the flag
 * is unset.
 *
 * Why this header and not `X-Forwarded-For`: a reverse proxy behind Cloudflare that
 * does not trust Cloudflare's ranges (e.g. Traefik without `forwardedHeaders`)
 * rewrites `X-Forwarded-For` to the Cloudflare edge address, and when it does trust
 * them the left-most entry is whatever the client sent. Cloudflare overwrites
 * `CF-Connecting-IP` on every request it proxies.
 *
 * Opt-in because any client that can reach the origin without passing through
 * Cloudflare can send this header and choose the IP we record.
 */
const getTrustedCfConnectingIp = (req: Request) => {
  if (env('NEXT_PRIVATE_TRUST_CF_CONNECTING_IP') !== 'true') {
    return undefined;
  }

  const parsedIp = ZIpSchema.safeParse(req.headers.get('cf-connecting-ip'));

  return parsedIp.success ? parsedIp.data : undefined;
};
