/**
 * Where the library reads its credentials. Plain process.env, read lazily at
 * call time (never at import) so the library has no dependency on the app's
 * env validation and can be lifted into its own package unchanged.
 *
 *   DHAN_CLIENT_ID     numeric client id. Optional when a token is present:
 *                      the id is also a claim inside the access-token JWT.
 *   DHAN_PIN + DHAN_TOTP_SECRET   headless token generation (preferred)
 *   DHAN_ACCESS_TOKEN  static 24h token pasted from web.dhan.co (fallback)
 *   API_KEY + API_SECRET   Dhan app credentials, only for the browser-consent
 *                      flow in consent.ts (also read as DHAN_API_KEY/_SECRET)
 */

export interface DhanCredentials {
  clientId: string | null;
  pin: string | null;
  totpSecret: string | null;
  staticToken: string | null;
  apiKey: string | null;
  apiSecret: string | null;
}

const clean = (v: string | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};

export function readCredentials(env: NodeJS.ProcessEnv = process.env): DhanCredentials {
  return {
    clientId: clean(env.DHAN_CLIENT_ID),
    pin: clean(env.DHAN_PIN),
    totpSecret: clean(env.DHAN_TOTP_SECRET),
    staticToken: clean(env.DHAN_ACCESS_TOKEN),
    apiKey: clean(env.DHAN_API_KEY) ?? clean(env.API_KEY),
    apiSecret: clean(env.DHAN_API_SECRET) ?? clean(env.API_SECRET),
  };
}

/** Decode a JWT payload without verifying it (we only need the claims Dhan put in it). */
export function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Token expiry in ms epoch (the JWT `exp` claim); null when it cannot be read. */
export function jwtExpiryMs(jwt: string): number | null {
  const exp = Number(jwtClaims(jwt).exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
}

/** The client id: env first, then the `dhanClientId` claim of the given token. */
export function resolveClientId(creds: DhanCredentials, token?: string | null): string | null {
  if (creds.clientId) return creds.clientId;
  const claim = token ? jwtClaims(token).dhanClientId : null;
  return claim == null ? null : String(claim);
}
