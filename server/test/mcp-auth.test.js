import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { createStorage as createObjectStorage } from '../src/storage.js';
import { createTunnusTokenVerifier } from '../src/mcp/auth.js';

const ISSUER = 'https://tunnus.test';
const CLIENT_ID = 'tavaranpaikka';
const BASE_URL = 'https://kehitys.example.test/tavara';
const GROUP_MAP = JSON.stringify({ 'tavara-keeper': 'keeper', 'tavara-member': 'member' });

describe('Tavaranpaikka MCP sign-in (Tunnus)', () => {
  let db;
  let tmpDir;
  let server;
  let baseUrl;
  let homeOrgId;
  let otherOrgId;
  let signing;
  let otherSigning;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tavaranpaikka-mcp-auth-'));
    db = createDb('pg-mem');
    ({ organizationId: homeOrgId } = await runMigrations(db));
    otherOrgId = crypto.randomUUID();
    await db.query(
      `INSERT INTO organizations (id, slug, name, default_locale, locales)
       VALUES ($1, 'other-parish', 'Muu seurakunta', 'fi', '["fi"]'::jsonb)`,
      [otherOrgId]
    );

    const pair = await generateKeyPair('RS256');
    const other = await generateKeyPair('RS256');
    signing = pair.privateKey;
    otherSigning = other.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const keySource = createLocalJWKSet({ keys: [jwk] });
    const verifyToken = createTunnusTokenVerifier({
      issuer: ISSUER,
      audience: [`${BASE_URL}/mcp`, CLIENT_ID],
      keySource,
    });

    const storage = createObjectStorage({ driver: 'local', localDir: tmpDir });
    this.config = loadConfig({
      NODE_ENV: 'test',
      AUTH_MODE: 'dev',
      LOCAL_STORAGE_DIR: tmpDir,
      BASE_URL,
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_GROUP_ROLE_MAP: GROUP_MAP,
    });
    this.app = createApp({ db, config: this.config, storage, mcpVerifyToken: verifyToken });
    this.storage = storage;
  });

  afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function mint(key, { sub = 'user-1', groups = [], aud = CLIENT_ID, iss = ISSUER } = {}) {
    return new SignJWT({ groups, name: 'Testi Käyttäjä', email: `${sub}@example.test` })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(iss)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(key);
  }

  async function startServer(app) {
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  async function connectClient(token) {
    const client = new Client({ name: 'test-agent', version: '1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/tavara/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return client;
  }

  function resultText(result) {
    return result.content.map((c) => c.text).join('\n');
  }

  it('answers 401 with the metadata pointer when no token is sent (subpath)', async () => {
    const res = await request(this.app)
      .post('/tavara/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tavaranpaikka_list_storages', arguments: {} } });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      `resource_metadata="https://kehitys.example.test/.well-known/oauth-protected-resource/tavara/mcp"`
    );
  });

  it('rejects a token signed by another key', async () => {
    const bad = await mint(otherSigning, { groups: ['tavara-keeper'] });
    const res = await request(this.app)
      .post('/tavara/mcp')
      .set('Authorization', `Bearer ${bad}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
  });

  it('rejects a token issued for another audience', async () => {
    const wrongAud = await mint(signing, { groups: ['tavara-keeper'], aud: 'some-other-app' });
    const res = await request(this.app)
      .post('/tavara/mcp')
      .set('Authorization', `Bearer ${wrongAud}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
  });

  it('rejects a token from another issuer', async () => {
    const wrongIss = await mint(signing, { groups: ['tavara-keeper'], iss: 'https://evil.test' });
    const res = await request(this.app)
      .post('/tavara/mcp')
      .set('Authorization', `Bearer ${wrongIss}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
  });

  it('stays closed (503) when Tunnus settings are missing, even with a valid token', async () => {
    const config = loadConfig({ NODE_ENV: 'test', AUTH_MODE: 'dev', LOCAL_STORAGE_DIR: tmpDir, BASE_URL });
    const app = createApp({
      db,
      config,
      storage: this.storage,
      mcpVerifyToken: async () => ({ sub: 'x', name: 'x', email: null, groups: ['tavara-keeper'] }),
    });
    const token = await mint(signing, { groups: ['tavara-keeper'] });
    const res = await request(app)
      .post('/tavara/mcp')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('MCP_AUTH_NOT_CONFIGURED');

    const meta = await request(app).get('/.well-known/oauth-protected-resource/tavara/mcp');
    expect(meta.status).toBe(404);
  });

  it('returns 403 for a valid user with no organisation or role', async () => {
    const token = await mint(signing, { groups: ['unrelated-group'] });
    const res = await request(this.app)
      .post('/tavara/mcp')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(403);
  });

  it('serves RFC 9728 metadata under the subpath', async () => {
    const res = await request(this.app).get('/.well-known/oauth-protected-resource/tavara/mcp');
    expect(res.status).toBe(200);
    expect(res.body.resource).toBe(`${BASE_URL}/mcp`);
    expect(res.body.authorization_servers).toEqual([ISSUER]);
    expect(res.body.bearer_methods_supported).toEqual(['header']);
  });

  it('lets a keeper list storages in their own organisation over the subpath', async () => {
    await startServer(this.app);
    const token = await mint(signing, { groups: ['tavara-keeper'] });
    const client = await connectClient(token);
    const result = await client.callTool({ name: 'tavaranpaikka_list_storages', arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it('refuses another organisation the caller does not belong to', async () => {
    await startServer(this.app);
    const token = await mint(signing, { groups: ['tavara-keeper'] });
    const client = await connectClient(token);
    const result = await client.callTool({
      name: 'tavaranpaikka_list_storages',
      arguments: { organizationId: otherOrgId },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('no access to the requested organization');
    await client.close();
  });

  it('allows an organisation given by manual membership, not only by group', async () => {
    await db.query(`INSERT INTO users (sub, display_name, email) VALUES ('manual-user', 'Käsin', 'manual@example.test')`);
    await db.query(
      `INSERT INTO memberships (user_sub, organization_id, role, source) VALUES ('manual-user', $1, 'keeper', 'manual')`,
      [otherOrgId]
    );
    await startServer(this.app);
    const token = await mint(signing, { sub: 'manual-user', groups: [] });
    const client = await connectClient(token);
    const result = await client.callTool({
      name: 'tavaranpaikka_list_storages',
      arguments: { organizationId: otherOrgId },
    });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it('denies write tools to a member who has no keeper role', async () => {
    await startServer(this.app);
    const token = await mint(signing, { groups: ['tavara-member'] });
    const client = await connectClient(token);
    const result = await client.callTool({
      name: 'tavaranpaikka_create_storage',
      arguments: { name: 'Kellari', kind: 'room' },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('needs the keeper role');

    const read = await client.callTool({ name: 'tavaranpaikka_list_storages', arguments: {} });
    expect(read.isError).toBe(true);
    await client.close();
  });
  describe('anonymous catalogue discovery', () => {
    const ACCEPT = 'application/json, text/event-stream';

    /** Parse a JSON or SSE body into an array of JSON-RPC messages. */
    function parseMessages(res) {
      if ((res.headers['content-type'] || '').includes('text/event-stream')) {
        return res.text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => JSON.parse(line.slice(5).trim()));
      }
      return [].concat(res.body);
    }

    function postAnon(body, headers = {}) {
      return request(this.app).post('/tavara/mcp').set('Accept', ACCEPT).set(headers).send(body);
    }

    it('lists tool names, descriptions and schemas without a token', async () => {
      const res = await postAnon.call(this, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.status).toBe(200);
      expect(res.headers['www-authenticate']).toBeUndefined();
      expect(res.headers['mcp-session-id']).toBeUndefined();
      const [msg] = parseMessages(res);
      const names = msg.result.tools.map((t) => t.name);
      expect(names).toContain('tavaranpaikka_list_storages');
      expect(msg.result.tools.every((t) => t.inputSchema && typeof t.description === 'string')).toBe(true);
    });

    it('accepts initialize, initialized, ping and a non-401 server/discover without a token', async () => {
      const init = await postAnon.call(this, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      expect(init.status).toBe(200);
      expect(init.headers['mcp-session-id']).toBeUndefined();

      const initialized = await postAnon.call(this, { jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(initialized.status).not.toBe(401);

      const ping = await postAnon.call(this, { jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(ping.status).toBe(200);

      const discover = await postAnon.call(this, { jsonrpc: '2.0', id: 3, method: 'server/discover' });
      expect(discover.status).not.toBe(401);
      expect(discover.headers['www-authenticate']).toBeUndefined();
    });

    it('answers 401 with the challenge for tools/call without a token', async () => {
      const res = await postAnon.call(this, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'tavaranpaikka_list_storages', arguments: {} },
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    });

    it('answers 401 for resources/list and GET streams without a token', async () => {
      const resources = await postAnon.call(this, { jsonrpc: '2.0', id: 1, method: 'resources/list' });
      expect(resources.status).toBe(401);
      expect(resources.headers['www-authenticate']).toContain('resource_metadata=');

      const get = await request(this.app).get('/tavara/mcp').set('Accept', 'text/event-stream');
      expect(get.status).toBe(401);
    });

    it('answers 401 for a mixed batch where one message needs auth', async () => {
      const res = await postAnon.call(this, [
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tavaranpaikka_list_storages', arguments: {} } },
      ]);
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    });

    it('does not treat an empty batch or a non-JSON-RPC body as anonymous', async () => {
      const empty = await postAnon.call(this, []);
      expect(empty.status).toBe(401);
      const notRpc = await postAnon.call(this, { hello: 'world' });
      expect(notRpc.status).toBe(401);
    });

    it('rejects a bad token even for a catalogue method (never falls back to anonymous)', async () => {
      const res = await postAnon.call(
        this,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { Authorization: 'Bearer not-a-real-token' }
      );
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
    });

    it('rejects a bad token on tools/call', async () => {
      const res = await postAnon.call(
        this,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tavaranpaikka_list_storages', arguments: {} } },
        { Authorization: 'Bearer not-a-real-token' }
      );
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
    });

    it('rejects a malformed Authorization header even for a catalogue method', async () => {
      const res = await postAnon.call(this, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Basic abc' });
      expect(res.status).toBe(401);
    });

    it('still lets a valid signed-in keeper list tools and call a tool', async () => {
      const token = await mint(signing, { groups: ['tavara-keeper'] });
      const list = await request(this.app)
        .post('/tavara/mcp')
        .set('Accept', ACCEPT)
        .set('Authorization', `Bearer ${token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(list.status).toBe(200);
      const call = await request(this.app)
        .post('/tavara/mcp')
        .set('Accept', ACCEPT)
        .set('Authorization', `Bearer ${token}`)
        .send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tavaranpaikka_list_storages', arguments: {} } });
      expect(call.status).toBe(200);
      const [msg] = parseMessages(call);
      expect(msg.result.isError).not.toBe(true);
    });
  });
});
