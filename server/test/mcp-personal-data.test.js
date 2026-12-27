import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { createStorage as createObjectStorage } from '../src/storage.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createStorage, getStorageDetail } from '../src/repositories/storagesRepo.js';
import { createPlace, createPlaceEntry } from '../src/repositories/placesRepo.js';
import { createItem, leaseItem } from '../src/repositories/itemsRepo.js';
import { createPublicReport } from '../src/repositories/reportsRepo.js';
import { addImageOverlay, addOwnerImage } from '../src/repositories/imagesRepo.js';
import { issueCode } from '../src/repositories/codesRepo.js';

/**
 * Personal data never reaches an MCP client (docs/mcp-personal-data.md).
 *
 * The test seeds distinctive people and contacts into every personal column, then calls every
 * tool and resource as each relevant role. No seeded string may occur in any raw response.
 * The tool list is enumerated, so a tool that is not called fails the test.
 */

const KEEPER = { sub: 'seed-keeper-sub-9913', name: 'Seedname Keeper Zxq', email: 'seed.keeper@example.test' };
const ADMIN = { sub: 'seed-admin-sub-4471', name: 'Seedname Admin Vbnm', email: 'seed.admin@example.test' };
const MEMBER = { sub: 'seed-member-sub-2280', name: 'Seedname Member Plok', email: 'seed.member@example.test' };
const RESPONSIBLE = {
  sub: 'seed-responsible-sub-6613',
  name: 'Seedname Responsible Qwerty',
  email: 'seed.responsible@example.test',
  phone: '+358 50 777 1234',
};
const BORROWER = 'Seedname Borrower Wdfg';
const REPORTER = { sub: 'seed-reporter-sub-3327', name: 'Seedname Reporter Hjkl' };
const RECIPIENT = 'seed.recipient@example.test';
const PERSONAL_ID = '010190-987Z';

/** Every distinctive personal string seeded into the data. None may appear in a raw response. */
const SEEDS = [
  KEEPER.sub, KEEPER.name, KEEPER.email,
  ADMIN.sub, ADMIN.name, ADMIN.email,
  MEMBER.sub, MEMBER.name, MEMBER.email,
  RESPONSIBLE.sub, RESPONSIBLE.name, RESPONSIBLE.email, RESPONSIBLE.phone,
  BORROWER,
  REPORTER.sub, REPORTER.name,
  RECIPIENT,
  PERSONAL_ID,
  'seed.text@example.test',
  'seed.place@example.test',
  'seed.item@example.test',
  'seed.entry@example.test',
  'seed.caption@example.test',
  'seed.label@example.test',
  'seed.note@example.test',
  'SEEDNOTE',
  '555 0199',
];

const PHOTO_URL = 'https://images.example.test/seed-photo.png';

describe('personal data in MCP results', () => {
  let db;
  let tmpDir;
  let config;
  let storage;
  let organizationId;
  let ids;
  /** @type {Array<{ role: string, call: string, text: string, isError: boolean }>} */
  let transcript;
  /** @type {Set<string>} */
  let calledTools;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tavaranpaikka-mcp-personal-'));
    db = createDb('pg-mem');
    const migrated = await runMigrations(db);
    organizationId = migrated.organizationId;
    config = loadConfig({
      NODE_ENV: 'test',
      AUTH_MODE: 'dev',
      LOCAL_STORAGE_DIR: tmpDir,
      SESSION_SECRET: 'personal-data-test-secret',
    });
    storage = createObjectStorage({ driver: 'local', localDir: tmpDir });
    transcript = [];
    calledTools = new Set();
    ids = await seedData();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * @param {{ sub: string, name: string, email: string | null }} user
   * @param {'member' | 'keeper' | 'admin'} role
   */
  function principalFor(user, role) {
    return {
      sub: user.sub,
      name: user.name,
      email: user.email,
      orgRoles: { [organizationId]: role },
      defaultOrgId: organizationId,
    };
  }

  /**
   * @param {unknown} principal
   */
  async function connect(principal) {
    const server = createMcpServer({ db, storage, config, principal, defaultLocale: 'fi' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'personal-data-test', version: '1.0' });
    await client.connect(clientTransport);
    return { server, client };
  }

  /**
   * Call a tool and record its raw text.
   * @param {string} role
   * @param {Client} client
   * @param {string} name
   * @param {Record<string, unknown>} args
   */
  async function call(role, client, name, args) {
    calledTools.add(name);
    const outcome = await invoke(client, name, args);
    transcript.push({ role, call: `tool ${name}`, text: outcome.text, isError: outcome.isError });
    return { text: outcome.text, isError: outcome.isError, json: parseJson(outcome.text) };
  }

  /**
   * Invoke a tool. The SDK answers invalid arguments with a JSON-RPC error (it throws here),
   * and a failed handler with an error result; both are returned as text.
   * @param {Client} client
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @returns {Promise<{ text: string, isError: boolean }>}
   */
  async function invoke(client, name, args) {
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
      return { text, isError: Boolean(result.isError) };
    } catch (err) {
      return { text: String(err && err.message ? err.message : err), isError: true };
    }
  }

  /**
   * Read a resource and record its raw text.
   * @param {string} role
   * @param {Client} client
   * @param {string} uri
   */
  async function read(role, client, uri) {
    try {
      const result = await client.readResource({ uri });
      const text = result.contents.map((c) => ('text' in c ? c.text : '')).join('\n');
      transcript.push({ role, call: `resource ${uri}`, text, isError: false });
      return parseJson(text);
    } catch (err) {
      const text = String(err && err.message ? err.message : err);
      transcript.push({ role, call: `resource ${uri}`, text, isError: true });
      return null;
    }
  }

  /** @param {string} text */
  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * Seed the personal data into every personal column the MCP layer can show.
   */
  async function seedData() {
    const ctx = { organizationId, locale: 'fi' };
    const storageRow = await createStorage(db, ctx, {
      name: 'Päävarasto seed.text@example.test',
      kind: 'room',
      description: `Ota yhteys ${'seed.text@example.test'} tai +358 40 555 0199`,
      createdBy: { sub: KEEPER.sub, name: KEEPER.name, email: KEEPER.email },
      responsiblePersonType: 'tunnus',
      responsiblePersonSub: RESPONSIBLE.sub,
      responsiblePersonName: RESPONSIBLE.name,
      responsiblePersonEmail: RESPONSIBLE.email,
      responsiblePersonPhone: RESPONSIBLE.phone,
    });
    const placeRow = await createPlace(db, ctx, {
      storageId: storageRow.id,
      name: 'Hylly seed.place@example.test',
      description: 'Lisätiedot seed.place@example.test',
      pinLabel: 'Pin seed.label@example.test',
      reportConfig: {
        kinds: ['depleted', 'broken', 'expired', 'other'],
        allowNote: true,
        allowPhoto: false,
        askName: true,
        requireSignin: false,
        recipients: [RECIPIENT],
      },
    });
    const itemRow = await createItem(db, ctx, {
      name: 'Kaivinkone seed.item@example.test',
      placeId: placeRow.id,
      description: `Tunnus ${PERSONAL_ID} ja seed.item@example.test`,
      category: 'Työkalut',
      status: 'ok',
      leaseable: true,
    });
    await leaseItem(db, ctx, itemRow.id, BORROWER, 'seed-actor');
    const entry = await createPlaceEntry(db, ctx, placeRow.id, {
      name: 'Teippi',
      quantityNote: 'seed.entry@example.test',
      quantity: 2,
    });

    const image = await addOwnerImage(db, ctx, {
      ownerKind: 'storage',
      ownerId: storageRow.id,
      imageKey: 'seed/storage-map.webp',
      width: 100,
      height: 80,
      caption: 'Kuva seed.caption@example.test',
    });
    await addImageOverlay(db, ctx, image.id, {
      targetKind: 'place',
      targetId: placeRow.id,
      shape: 'pin',
      coords: { x: 10, y: 20 },
      label: 'Hylly seed.label@example.test',
    });

    const itemCode = await issueCode(db, ctx, 'item', itemRow.id);
    const storageCode = await issueCode(db, ctx, 'storage', storageRow.id);
    const placeCode = await issueCode(db, ctx, 'place', placeRow.id);

    // A report by a signed-in keeper, one by a named reporter with a subject, one by name only.
    const keeperReport = await createPublicReport(
      db,
      ctx,
      placeRow.id,
      { kind: 'other', itemId: null, note: 'Seed note SEEDNOTE seed.note@example.test', name: KEEPER.name },
      'seed-hash-keeper',
      { sub: KEEPER.sub }
    );
    const reporterReport = await createPublicReport(
      db,
      ctx,
      placeRow.id,
      { kind: 'broken', itemId: itemRow.id, note: 'Rikki seed.note@example.test', name: REPORTER.name },
      'seed-hash-reporter',
      { sub: REPORTER.sub }
    );
    await createPublicReport(
      db,
      ctx,
      placeRow.id,
      { kind: 'depleted', itemId: null, note: '', name: 'Seedname Nameonly Asdf' },
      'seed-hash-nameonly',
      null
    );

    // Confirm the seeds are really in the database, so the leak check below means something.
    const raw = await db.query('SELECT leased_to FROM items WHERE id = $1', [itemRow.id]);
    expect(raw.rows[0].leased_to).toBe(BORROWER);
    const rawStorage = await getStorageDetail(db, ctx, storageRow.id);
    expect(rawStorage.responsiblePerson.name).toBe(RESPONSIBLE.name);
    expect(rawStorage.createdBy.email).toBe(KEEPER.email);

    return {
      storageId: storageRow.id,
      placeId: placeRow.id,
      itemId: itemRow.id,
      entryId: entry.id,
      itemCode: itemCode.code,
      storageCode: storageCode.code,
      placeCode: placeCode.code,
      keeperReportId: keeperReport.id,
      reporterReportId: reporterReport.id,
    };
  }

  it('returns no seeded personal string to any role, for every tool and resource', async () => {
    const pngBuffer = await sharp({
      create: { width: 20, height: 20, channels: 4, background: { r: 0, g: 128, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    vi.stubGlobal('fetch', async (url) => {
      if (String(url) === PHOTO_URL) {
        return new Response(pngBuffer, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(pngBuffer.byteLength) },
        });
      }
      throw new Error(`Unexpected fetch call to ${url}`);
    });

    const roles = [
      { role: 'keeper', user: KEEPER, level: 'keeper' },
      { role: 'admin', user: ADMIN, level: 'admin' },
      { role: 'member', user: MEMBER, level: 'member' },
    ];

    /** @type {string[]} */
    let listedTools = [];
    for (const { role, user, level } of roles) {
      const { server, client } = await connect(principalFor(user, level));
      const listed = await client.listTools();
      listedTools = listed.tools.map((t) => t.name).sort();

      await call(role, client, 'tavaranpaikka_list_storages', {});
      await call(role, client, 'tavaranpaikka_get_storage', { storageId: ids.storageId });
      await call(role, client, 'tavaranpaikka_create_storage', {
        name: `Uusi varasto ${role}`,
        description: 'Kuvaus seed.created@example.test',
        responsiblePerson: 'self',
      });
      await call(role, client, 'tavaranpaikka_create_storage', {
        name: 'Varasto nimellä',
        responsiblePersonName: RESPONSIBLE.name,
        responsiblePersonEmail: RESPONSIBLE.email,
      });
      await call(role, client, 'tavaranpaikka_list_places', { storageId: ids.storageId });
      await call(role, client, 'tavaranpaikka_get_place', { placeId: ids.placeId });
      await call(role, client, 'tavaranpaikka_create_place', { storageId: ids.storageId, name: 'Uusi hylly' });
      await call(role, client, 'tavaranpaikka_list_items', {});
      await call(role, client, 'tavaranpaikka_get_item', { itemId: ids.itemId });
      await call(role, client, 'tavaranpaikka_create_item', { name: 'Uusi esine', placeId: ids.placeId });
      await call(role, client, 'tavaranpaikka_create_item', {
        name: 'Esine',
        photoUrl: PHOTO_URL,
        photoCaption: 'Kuva seed.caption@example.test',
      });
      await call(role, client, 'tavaranpaikka_update_item', { itemId: ids.itemId, description: 'Päivitetty' });
      await call(role, client, 'tavaranpaikka_move_item', { itemId: ids.itemId, placeId: ids.placeId });
      await call(role, client, 'tavaranpaikka_add_item_photo', { itemId: ids.itemId, photoUrl: PHOTO_URL });
      await call(role, client, 'tavaranpaikka_add_storage_photo', {
        storageId: ids.storageId,
        photoUrl: PHOTO_URL,
        caption: 'Pohja',
      });
      await call(role, client, 'tavaranpaikka_resolve_code', { code: ids.itemCode });
      await call(role, client, 'tavaranpaikka_resolve_code', { code: ids.storageCode });
      await call(role, client, 'tavaranpaikka_resolve_code', { code: ids.placeCode });
      await call(role, client, 'tavaranpaikka_issue_code', { kind: 'place', targetId: ids.placeId });
      await call(role, client, 'tavaranpaikka_record_inspection', { storageId: ids.storageId });
      await call(role, client, 'tavaranpaikka_list_reports', {});
      await call(role, client, 'tavaranpaikka_create_report', {
        placeId: ids.placeId,
        kind: 'other',
        note: 'Ilmoitus ilman nimeä',
      });

      // Resources, as the same role.
      await read(role, client, 'tavara://storages');
      await read(role, client, `tavara://storages/${ids.storageId}`);
      await read(role, client, `tavara://items/${ids.itemId}`);
      await read(role, client, `tavara://codes/${ids.itemCode}`);
      await read(role, client, `tavara://codes/${ids.storageCode}`);

      await client.close();
      await server.close();
    }

    // Every listed tool was called at least once (enumerated from tools/list).
    const notCalled = listedTools.filter((name) => !calledTools.has(name));
    expect(notCalled).toEqual([]);
    expect(listedTools.length).toBeGreaterThan(0);

    // The writes that must be refused were refused, with the app's message and no echo.
    const refusedNames = transcript.filter(
      (t) => t.call === 'tool tavaranpaikka_create_storage' && t.text.includes('cannot be set through MCP')
    );
    expect(refusedNames.length).toBeGreaterThan(0);

    // No seeded personal string appears in any raw response, for any role.
    const leaks = [];
    for (const entry of transcript) {
      const lower = entry.text.toLowerCase();
      for (const seed of SEEDS) {
        if (lower.includes(seed.toLowerCase())) {
          leaks.push(`${entry.role} ${entry.call}: ${seed}`);
        }
      }
    }
    expect(leaks).toEqual([]);
    expect(transcript.length).toBeGreaterThan(60);
  });

  it('shows the signed-in user as "self" and everyone else as a reference that differs per viewer', async () => {
    const keeper = await connect(principalFor(KEEPER, 'keeper'));
    const admin = await connect(principalFor(ADMIN, 'admin'));

    const keeperDetail = await call('keeper', keeper.client, 'tavaranpaikka_get_storage', {
      storageId: ids.storageId,
    });
    const adminDetail = await call('admin', admin.client, 'tavaranpaikka_get_storage', {
      storageId: ids.storageId,
    });

    // The keeper created the storage; the responsible person is someone else.
    expect(keeperDetail.json.createdBy).toBe('self');
    expect(adminDetail.json.createdBy).toMatch(/^person:[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(keeperDetail.json.responsiblePerson).toMatch(/^person:[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(adminDetail.json.responsiblePerson).toMatch(/^person:[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(keeperDetail.json.responsiblePerson).not.toBe(adminDetail.json.responsiblePerson);
    expect(adminDetail.json.createdBy).not.toBe(keeperDetail.json.responsiblePerson);

    // The same person gets the same reference from the summary and the detail.
    const summaries = await call('keeper', keeper.client, 'tavaranpaikka_list_storages', {});
    const summary = summaries.json.find((s) => s.id === ids.storageId);
    expect(summary.responsiblePerson).toBe(keeperDetail.json.responsiblePerson);
    expect(summary.createdBy).toBe('self');

    // A reference is stable for the same viewer.
    const again = await call('keeper', keeper.client, 'tavaranpaikka_get_storage', { storageId: ids.storageId });
    expect(again.json.responsiblePerson).toBe(keeperDetail.json.responsiblePerson);

    // The lease holder is a reference, not the borrower's name.
    const item = await call('keeper', keeper.client, 'tavaranpaikka_get_item', { itemId: ids.itemId });
    expect(item.json.leasedTo).toMatch(/^person:[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(item.json.leasedAt).toBeTruthy();

    // Reports: the keeper's own report shows "self"; others show references; no notes.
    const reports = await call('keeper', keeper.client, 'tavaranpaikka_list_reports', {});
    const own = reports.json.find((r) => r.id === ids.keeperReportId);
    const other = reports.json.find((r) => r.id === ids.reporterReportId);
    expect(own.reporter).toBe('self');
    expect(other.reporter).toMatch(/^person:[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(other.hasNote).toBe(true);
    expect(other).not.toHaveProperty('note');
    expect(other).not.toHaveProperty('reporterName');

    await keeper.client.close();
    await keeper.server.close();
    await admin.client.close();
    await admin.server.close();
  });

  it('gives the MCP-created report no reporter, and the self-responsible storage "self" without recording a creator', async () => {
    const keeper = await connect(principalFor(KEEPER, 'keeper'));
    const created = await call('keeper', keeper.client, 'tavaranpaikka_create_storage', {
      name: 'Oma varasto',
      responsiblePerson: 'self',
    });
    expect(created.isError).toBe(false);
    expect(created.json.responsiblePerson).toBe('self');
    expect(created.json.createdBy).toBeNull();

    // A kind with no open report yet, so the report is new and not merged into another one.
    const report = await call('keeper', keeper.client, 'tavaranpaikka_create_report', {
      placeId: ids.placeId,
      kind: 'expired',
      note: 'Pieni huomio',
    });
    expect(report.json.deduplicated).toBe(false);
    expect(report.json.reporter).toBeNull();
    expect(report.json.hasNote).toBe(true);
    expect(report.json).not.toHaveProperty('note');

    await keeper.client.close();
    await keeper.server.close();
  });

  it('refuses "self" for the stdio CLI, which has no signed-in user', async () => {
    const cli = await connect({
      sub: 'local-cli',
      name: 'Local MCP CLI',
      email: null,
      orgRoles: { [organizationId]: 'admin' },
      defaultOrgId: organizationId,
    });
    const result = await call('local-cli', cli.client, 'tavaranpaikka_create_storage', {
      name: 'CLI varasto',
      responsiblePerson: 'self',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('The local CLI has no signed-in user');
    await cli.client.close();
    await cli.server.close();
  });

  it('lets the stdio CLI create a storage without a responsible person, and refuses "self" for it', async () => {
    const cli = await connect({
      sub: 'local-cli',
      name: 'Local MCP CLI',
      email: null,
      orgRoles: { [organizationId]: 'admin' },
      defaultOrgId: organizationId,
    });
    const plain = await call('local-cli', cli.client, 'tavaranpaikka_create_storage', { name: 'CLI plain' });
    expect(plain.isError).toBe(false);
    expect(plain.json.name).toBe('CLI plain');
    expect(plain.json.responsiblePerson).toBeNull();
    const withSelf = await call('local-cli', cli.client, 'tavaranpaikka_create_storage', {
      name: 'CLI self',
      responsiblePerson: 'self',
    });
    expect(withSelf.isError).toBe(true);
    expect(withSelf.text).toContain('The local CLI has no signed-in user');
    await cli.client.close();
    await cli.server.close();
  });

  it('refuses a write whose text contains a mask, so a real value is not overwritten by one', async () => {
    const keeper = await connect(principalFor(KEEPER, 'keeper'));
    const result = await call('keeper', keeper.client, 'tavaranpaikka_update_item', {
      itemId: ids.itemId,
      description: 'Vanha kuvaus [email hidden]',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('text contains a hidden part; leave the field out or edit it in the web app');
    await keeper.client.close();
    await keeper.server.close();
  });

  it('does not answer a removed name or email field with its value', async () => {
    const keeper = await connect(principalFor(KEEPER, 'keeper'));
    const result = await invoke(keeper.client, 'tavaranpaikka_create_report', {
      placeId: ids.placeId,
      kind: 'other',
      reporterName: REPORTER.name,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Reporter names cannot be set through MCP');
    expect(result.text).not.toContain(REPORTER.name);
    await keeper.client.close();
    await keeper.server.close();
  });
});
