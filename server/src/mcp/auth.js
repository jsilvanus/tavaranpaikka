import { createRemoteJWKSet, jwtVerify } from 'jose';
import { mapGroupsToOrgRoles, ROLE_RANK } from '../middleware/auth.js';

/**
 * Tunnus sign-in for the MCP endpoint. Tavaranpaikka is a resource server here:
 * it verifies the Tunnus access token (RS256 via JWKS, issuer, audience, expiry)
 * and derives the caller's organisations and roles with the same rules as web login
 * (OIDC_GROUP_ROLE_MAP plus manual memberships in the database).
 *
 * If OIDC_ISSUER or OIDC_CLIENT_ID is missing, /mcp stays closed (503).
 */

/** @typedef {{ sub: string, name: string, email: string | null, groups: string[] }} VerifiedClaims */
/** @typedef {{ sub: string, name: string, email: string | null, orgRoles: Record<string, 'member'|'keeper'|'admin'>, defaultOrgId: string }} McpPrincipal */

export const MCP_PATH = '/mcp';

/**
 * JSON-RPC methods that may be called without a token. They expose only the
 * server's tool catalogue (names, descriptions, schemas) and never user or
 * database data. Everything else requires a valid Tunnus token.
 */
export const ANONYMOUS_MCP_METHODS = Object.freeze(
  new Set(['server/discover', 'initialize', 'notifications/initialized', 'ping', 'tools/list'])
);

/**
 * True only if the body is a JSON-RPC request, notification or batch in which EVERY
 * message uses a method from ANONYMOUS_MCP_METHODS. Empty batches, non-objects,
 * responses (no method) and any other method are not anonymous.
 * @param {unknown} body
 * @returns {boolean}
 */
export function isAnonymousMcpBody(body) {
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) return false;
  return messages.every(
    (msg) =>
      msg !== null &&
      typeof msg === 'object' &&
      !Array.isArray(msg) &&
      typeof msg.method === 'string' &&
      ANONYMOUS_MCP_METHODS.has(msg.method)
  );
}

/** @param {import('../config.js').AppConfig} config */
export function isMcpAuthConfigured(config) {
  return Boolean(config.oidcIssuer && config.oidcClientId);
}

/** Public URL of the MCP resource, including any subpath (e.g. https://host/tavara/mcp). */
/** @param {import('../config.js').AppConfig} config */
export function mcpResourceUrl(config) {
  return `${config.baseUrl.replace(/\/+$/, '')}${MCP_PATH}`;
}

/** Path of the RFC 9728 metadata document for the MCP resource, at the app root. */
/** @param {import('../config.js').AppConfig} config */
export function mcpMetadataPath(config) {
  return `/.well-known/oauth-protected-resource${config.basePath || ''}${MCP_PATH}`;
}

/** @param {import('../config.js').AppConfig} config */
function mcpMetadataUrl(config) {
  return `${new URL(config.baseUrl).origin}${mcpMetadataPath(config)}`;
}

/**
 * Build a token verifier for Tunnus access tokens.
 * @param {{ issuer: string, audience: string[], keySource?: any }} options
 *   keySource defaults to the JWKS published by the issuer (tests may pass a local key set).
 * @returns {(token: string) => Promise<VerifiedClaims>}
 */
export function createTunnusTokenVerifier({ issuer, audience, keySource }) {
  let jwksPromise = null;
  const getKeys = () => {
    if (keySource) return keySource;
    if (!jwksPromise) {
      jwksPromise = (async () => {
        const discovery = await fetch(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
        if (!discovery.ok) throw new Error(`Tunnus discovery failed: HTTP ${discovery.status}`);
        const doc = await discovery.json();
        if (!doc.jwks_uri) throw new Error('Tunnus discovery has no jwks_uri');
        return createRemoteJWKSet(new URL(doc.jwks_uri));
      })().catch((err) => {
        jwksPromise = null;
        throw err;
      });
    }
    return jwksPromise;
  };

  return async (token) => {
    const { payload } = await jwtVerify(token, await getKeys(), {
      issuer,
      audience,
      algorithms: ['RS256'],
    });
    const sub = String(payload.sub || '');
    if (!sub) throw new Error('Token has no sub claim');
    const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : null;
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : email || sub;
    const groups = Array.isArray(payload.groups) ? payload.groups.map(String) : [];
    return { sub, name, email, groups };
  };
}

/**
 * Derive the caller's organisation roles: groups mapped like web login, plus manual memberships.
 * The higher of the two wins per organisation.
 * @param {import('../db.js').DbClient} db
 * @param {import('../config.js').AppConfig} config
 * @param {VerifiedClaims} claims
 * @returns {Promise<McpPrincipal | null>}
 */
export async function resolvePrincipal(db, config, claims) {
  const orgsRes = await db.query('SELECT id, slug FROM organizations');
  const slugRoles = mapGroupsToOrgRoles(claims.groups, config.oidcGroupRoleMap, config.defaultOrganizationSlug);

  /** @type {Record<string, 'member'|'keeper'|'admin'>} */
  const orgRoles = {};
  for (const row of orgsRes.rows) {
    const role = slugRoles[row.slug];
    if (role && ROLE_RANK[role]) orgRoles[row.id] = role;
  }

  const manualRes = await db.query(
    `SELECT organization_id, role FROM memberships WHERE user_sub = $1 AND source = 'manual'`,
    [claims.sub]
  );
  for (const row of manualRes.rows) {
    const cur = orgRoles[row.organization_id];
    if (ROLE_RANK[row.role] && (!cur || ROLE_RANK[row.role] > ROLE_RANK[cur])) {
      orgRoles[row.organization_id] = row.role;
    }
  }

  const orgIds = Object.keys(orgRoles);
  if (orgIds.length === 0) return null;

  const defaultRow = orgsRes.rows.find((o) => o.slug === config.defaultOrganizationSlug && orgRoles[o.id]);
  return {
    sub: claims.sub,
    name: claims.name,
    email: claims.email,
    orgRoles,
    defaultOrgId: defaultRow ? defaultRow.id : orgIds[0],
  };
}

function challenge(res, config, error, description) {
  const parts = [`Bearer resource_metadata="${mcpMetadataUrl(config)}"`, 'scope="mcp"'];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description.replace(/"/g, "'")}"`);
  res.setHeader('WWW-Authenticate', parts.join(', '));
  return res.status(401).json({ error: { code: error || 'UNAUTHORIZED', message: description || 'Authentication required' } });
}

/**
 * Express middleware guarding /mcp. Sets req.mcpPrincipal on success.
 * @param {{
 *   db: import('../db.js').DbClient,
 *   config: import('../config.js').AppConfig,
 *   verifyToken?: (token: string) => Promise<VerifiedClaims>
 * }} deps
 * @returns {import('express').RequestHandler}
 */
export function createMcpAuthenticator({ db, config, verifyToken }) {
  let verify = verifyToken || null;
  const getVerifier = () => {
    if (!verify) {
      verify = createTunnusTokenVerifier({
        issuer: config.oidcIssuer,
        audience: [mcpResourceUrl(config), config.oidcClientId],
      });
    }
    return verify;
  };

  return async (req, res, next) => {
    try {
      if (!isMcpAuthConfigured(config)) {
        return res.status(503).json({
          error: { code: 'MCP_AUTH_NOT_CONFIGURED', message: 'MCP sign-in is not configured (OIDC_ISSUER and OIDC_CLIENT_ID are required)' },
        });
      }

      // Anonymous discovery: no Authorization header at all, a POST, no session id, and
      // only catalogue methods in the body. Any Authorization header (even a bad one)
      // skips this and goes through token verification below.
      if (
        req.headers.authorization === undefined &&
        req.headers['mcp-session-id'] === undefined &&
        req.method === 'POST' &&
        isAnonymousMcpBody(req.body)
      ) {
        // @ts-ignore - augmented request property
        req.mcpAnonymous = true;
        return next();
      }

      const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
      if (!match) {
        return challenge(res, config);
      }

      let claims;
      try {
        claims = await getVerifier()(match[1]);
      } catch (err) {
        return challenge(res, config, 'invalid_token', err instanceof Error ? err.message : 'Invalid token');
      }

      const principal = await resolvePrincipal(db, config, claims);
      if (!principal) {
        return res.status(403).json({
          error: { code: 'INSUFFICIENT_SCOPE', message: 'No Tavaranpaikka organisation or role for this user' },
        });
      }

      // @ts-ignore - augmented request property
      req.mcpPrincipal = principal;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * RFC 9728 protected resource metadata for the MCP endpoint.
 * @param {import('../config.js').AppConfig} config
 * @returns {import('express').RequestHandler}
 */
export function mcpMetadataHandler(config) {
  return (_req, res) => {
    if (!isMcpAuthConfigured(config)) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    res.json({
      resource: mcpResourceUrl(config),
      authorization_servers: [config.oidcIssuer],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
  };
}
