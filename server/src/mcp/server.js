import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError, badRequest, forbidden, unauthorized } from '../errors.js';
import { issueCode } from '../repositories/codesRepo.js';
import { resolvePublicCode } from '../repositories/codesRepo.js';
import {
  createItem,
  getItemById,
  listItems,
  moveItem,
  updateItem,
} from '../repositories/itemsRepo.js';
import {
  createPlace,
  getPlaceById,
  listPlaces,
} from '../repositories/placesRepo.js';
import {
  createPublicReport,
  listReports,
} from '../repositories/reportsRepo.js';
import {
  createStorage,
  getStorageDetail,
  listStorageSummaries,
  recordInspection,
  updateStorageImage,
} from '../repositories/storagesRepo.js';
import { downloadAndAttachImage } from './downloadImage.js';
import { ROLE_RANK } from '../middleware/auth.js';
import { assertNoHiddenParts, createPersonRefs, maskContacts } from './people.js';
import { reportReporterColumns, storagePersonColumns } from './personRows.js';
import {
  MCP_REPORTER_NAME,
  viewCodeRecord,
  viewCodeResolution,
  viewImage,
  viewItem,
  viewPlace,
  viewReport,
  viewStorageDetail,
  viewStorageSummary,
} from './views.js';

/** Subject of the operator's stdio connection (cli.js). It has no signed-in user to be responsible. */
const LOCAL_CLI_SUB = 'local-cli';

const REMOVED_PERSON_MESSAGE =
  'Names and emails of responsible people cannot be set through MCP. Use responsiblePerson "self", or set the person in the app.';
const REMOVED_REPORTER_MESSAGE =
  'Reporter names cannot be set through MCP. The report is filed as "MCP Agent"; set names in the app.';

/**
 * An input that is no longer accepted. It stays in the schema only so that a caller who still
 * sends it gets a clear message instead of a silent drop.
 * @param {string} message
 */
function refusedInput(message) {
  return z
    .any()
    .optional()
    .superRefine((value, ctx) => {
      if (value !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }
    })
    .describe('Not accepted. Set this in the app.');
}

/**
 * Format standard tool result object for MCP.
 * @param {unknown} value
 * @returns {{ content: Array<{ type: 'text', text: string }> }}
 */
function jsonResult(value) {
  return {
    content: [
      {
        type: /** @type {const} */ ('text'),
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

/**
 * The message an AI client may see for a failure. Only messages the app wrote on purpose
 * (AppError) and validation messages (zod) pass, masked. Anything else becomes one generic
 * message, and the original is logged without personal data.
 * @param {unknown} err
 * @param {string} where tool or resource name, for the log
 * @returns {string}
 */
function publicMessage(err, where) {
  if (err instanceof AppError) return maskContacts(err.message);
  if (err instanceof z.ZodError) {
    return maskContacts(err.issues.map((issue) => issue.message).join('; '));
  }
  const info = /** @type {{ name?: unknown, code?: unknown }} */ (err || {});
  console.error(`[tavaranpaikka-mcp] ${where} failed`, { name: info.name, code: info.code });
  return 'The operation failed. Check the data in the app and try again.';
}

/**
 * Format error result for MCP tool call.
 * @param {unknown} error
 * @param {string} where
 * @returns {{ isError: true, content: Array<{ type: 'text', text: string }> }}
 */
function errorResult(error, where) {
  return {
    isError: true,
    content: [
      {
        type: /** @type {const} */ ('text'),
        text: `Error: ${publicMessage(error, where)}`,
      },
    ],
  };
}

/**
 * Run a resource read; failures reach the client with the same message rules as tools.
 * @template T
 * @param {string} where
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function asResource(where, fn) {
  try {
    return await fn();
  } catch (err) {
    throw new Error(publicMessage(err, where));
  }
}

/**
 * Create a configured MCP Server instance for Tavaranpaikka.
 *
 * Results never contain names, emails or account ids of people: they are person references
 * (see people.js and views.js, and docs/mcp-personal-data.md).
 *
 * @param {{
 *   db: import('../db.js').DbClient,
 *   storage: import('../storage.js').ObjectStorage,
 *   config: import('../config.js').AppConfig,
 *   principal: null | { sub: string, name: string, email: string | null, orgRoles: Record<string, 'member' | 'keeper' | 'admin'>, defaultOrgId: string },
 *   defaultLocale?: string
 * }} deps
 * @returns {McpServer}
 */
export function createMcpServer({ db, storage, config, principal, defaultLocale = 'fi' }) {
  if (!config || !config.sessionSecret) {
    throw new Error('createMcpServer requires the app config (its sessionSecret derives person references)');
  }
  // principal === null is the anonymous catalogue mode: tools are listed, but every
  // tool call and resource read is refused by scope() below.
  if (principal !== null && (!principal || !principal.orgRoles || !principal.defaultOrgId)) {
    throw new Error('createMcpServer requires an authenticated principal or null for anonymous discovery');
  }
  const defaultOrgId = principal ? principal.defaultOrgId : null;
  const server = new McpServer(
    {
      name: 'tavaranpaikka',
      version: '0.10.2',
    },
    {
      capabilities: {
        tools: {},
        resources: {
          listChanged: true,
        },
      },
    }
  );

  /**
   * Resolve the organisation for a call and check the caller's role there.
   * Only organisations the caller belongs to are allowed; the default is the caller's own default.
   * @param {string} [requestedOrgId]
   * @param {'member' | 'keeper' | 'admin'} [minRole='keeper']
   * @returns {import('../types.js').RequestContext}
   */
  function scope(requestedOrgId, minRole = 'keeper') {
    if (!principal) {
      throw unauthorized('Unauthorized: sign in required');
    }
    const orgId = requestedOrgId || defaultOrgId;
    const role = principal.orgRoles[orgId];
    if (!role) {
      throw forbidden('Forbidden: no access to the requested organization');
    }
    if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
      throw forbidden(`Forbidden: this action needs the ${minRole} role`);
    }
    return { organizationId: orgId, locale: defaultLocale };
  }

  /**
   * Person references as seen by the signed-in user in this organisation.
   * @param {import('../types.js').RequestContext} ctx
   */
  function refsFor(ctx) {
    if (!principal) {
      throw unauthorized('Unauthorized: sign in required');
    }
    return createPersonRefs({
      sessionSecret: config.sessionSecret,
      organizationId: ctx.organizationId,
      viewer: principal,
    });
  }

  /**
   * The signed-in user as a responsible person (stored as a Tunnus account, as the web app does).
   * @returns {{ sub: string, name: string, email: string | null }}
   */
  function signedInUserAsPerson() {
    if (!principal || principal.sub === LOCAL_CLI_SUB) {
      throw badRequest(
        'The local CLI has no signed-in user. Set the responsible person in the app.',
        'NO_SIGNED_IN_USER'
      );
    }
    return {
      sub: principal.sub,
      name: principal.name || principal.sub,
      email: principal.email || null,
    };
  }

  /**
   * Storage summaries as views, with the person columns the summary does not carry.
   * @param {import('../types.js').RequestContext} ctx
   * @param {import('../types.js').StorageSummary[]} summaries
   */
  async function storageSummaryViews(ctx, summaries) {
    const persons = await storagePersonColumns(db, ctx, summaries.map((s) => s.id));
    const refs = refsFor(ctx);
    return summaries.map((s) => viewStorageSummary(s, refs, persons.get(s.id)));
  }

  /**
   * Reports as views, with the reporter columns the report row does not carry.
   * @param {import('../types.js').RequestContext} ctx
   * @param {Record<string, any>[]} reports
   */
  async function reportViews(ctx, reports) {
    const columns = await reportReporterColumns(db, ctx, reports.map((r) => r.id));
    const refs = refsFor(ctx);
    return reports.map((r) => viewReport(r, refs, columns.get(r.id)));
  }

  /**
   * A code resolution as a view.
   * @param {import('../types.js').RequestContext} ctx
   * @param {import('../types.js').CodeResolution | null} resolution
   */
  async function codeViews(ctx, resolution) {
    if (!resolution) return null;
    const persons = await storagePersonColumns(
      db,
      ctx,
      resolution.storage ? [resolution.storage.id] : []
    );
    return viewCodeResolution(resolution, refsFor(ctx), persons);
  }

  // =========================================================================
  // RESOURCES
  // =========================================================================

  server.resource(
    'storages',
    'tavara://storages',
    {
      description: 'List of all storage rooms, first-aid kits, and cabinets in the organization. People are references, not names.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const views = await asResource('storages', async () => {
        const ctx = scope();
        return storageSummaryViews(ctx, await listStorageSummaries(db, ctx));
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(views, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'storage-detail',
    new ResourceTemplate('tavara://storages/{storageId}', { list: undefined }),
    {
      description: 'Detailed view of a storage room, including places, photo gallery, and inventory summary. People are references, not names.',
      mimeType: 'application/json',
    },
    async (uri, { storageId }) => {
      const view = await asResource('storage-detail', async () => {
        const ctx = scope();
        const detail = await getStorageDetail(db, ctx, String(storageId));
        return viewStorageDetail(detail, refsFor(ctx));
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(view, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'item-detail',
    new ResourceTemplate('tavara://items/{itemId}', { list: undefined }),
    {
      description: 'Detailed view of an inventory item including location, status, photos, and QR code. Lease holders are references, not names.',
      mimeType: 'application/json',
    },
    async (uri, { itemId }) => {
      const view = await asResource('item-detail', async () => {
        const ctx = scope();
        const item = await getItemById(db, ctx, String(itemId));
        return viewItem(item, refsFor(ctx));
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(view, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'code-detail',
    new ResourceTemplate('tavara://codes/{code}', { list: undefined }),
    {
      description: 'Resolved target of a QR / Crockford base32 code. Notes on reports are not included; see the app.',
      mimeType: 'application/json',
    },
    async (uri, { code }) => {
      const view = await asResource('code-detail', async () => {
        const ctx = scope(undefined, 'member');
        return codeViews(ctx, await resolvePublicCode(db, ctx, String(code)));
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(view, null, 2),
          },
        ],
      };
    }
  );

  // =========================================================================
  // TOOLS
  // =========================================================================

  // 1. List storages
  server.tool(
    'tavaranpaikka_list_storages',
    'List all storages (rooms, kits, cabinets, vehicles) with item/place summary counts and inspection status. Responsible person and creator are references ("self" or "person:XXXXXXXX"), never names or emails.',
    {
      kind: z
        .enum(['room', 'kit', 'cabinet', 'vehicle', 'other', 'first_aid'])
        .optional()
        .describe('Optional filter by storage kind'),
      q: z.string().optional().describe('Optional search query to filter by storage name or description'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const storages = await listStorageSummaries(db, ctx, {
          kind: args.kind,
          q: args.q,
        });
        return jsonResult(await storageSummaryViews(ctx, storages));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_list_storages');
      }
    }
  );

  // 2. Get storage detail
  server.tool(
    'tavaranpaikka_get_storage',
    'Get full storage details including child places, photos, inspection interval, and open report counts. Responsible person and creator are references, never names or emails. Report notes are not included; read them in the app.',
    {
      storageId: z.string().describe('UUID of the storage'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const detail = await getStorageDetail(db, ctx, args.storageId);
        return jsonResult(viewStorageDetail(detail, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_get_storage');
      }
    }
  );

  // 3. Create storage
  server.tool(
    'tavaranpaikka_create_storage',
    'Create a new storage room, kit, or cabinet. Set responsiblePerson to "self" to make the signed-in user responsible; any other person is set in the app (names and emails are not accepted here). Can optionally download and attach a photo from a URL (e.g. from ImageHost MCP).',
    {
      name: z.string().min(1).max(200).describe('Storage name (e.g. "Päävarasto" or "Ensiapulaukku 1")'),
      kind: z
        .enum(['room', 'kit', 'cabinet', 'vehicle', 'other', 'first_aid'])
        .default('room')
        .describe('Kind of storage'),
      description: z.string().max(2000).optional().describe('Description of the storage location'),
      publicListed: z.boolean().default(true).describe('Whether this storage appears in public lists'),
      inspectionIntervalDays: z.number().int().positive().nullable().optional().describe('Periodic inspection interval in days'),
      notifyBeforeDays: z.number().int().min(1).max(365).nullable().optional().describe('Days before inspection to notify'),
      responsiblePerson: z
        .literal('self')
        .optional()
        .describe('"self" makes the signed-in user the responsible person. Other people are set in the app.'),
      responsiblePersonName: refusedInput(REMOVED_PERSON_MESSAGE),
      responsiblePersonEmail: refusedInput(REMOVED_PERSON_MESSAGE),
      photoUrl: z
        .string()
        .url()
        .optional()
        .describe('Optional image URL (e.g. from ImageHost MCP) to download and attach to this storage immediately'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.name, args.description]);
        const user = signedInUserAsPerson();
        const responsible = args.responsiblePerson === 'self' ? user : null;
        const created = await createStorage(db, ctx, {
          name: args.name,
          kind: args.kind,
          description: args.description || '',
          publicListed: args.publicListed,
          inspectionIntervalDays: args.inspectionIntervalDays ?? null,
          notifyBeforeDays: args.notifyBeforeDays ?? null,
          createdBy: user,
          responsiblePersonType: responsible ? 'tunnus' : null,
          responsiblePersonSub: responsible ? responsible.sub : null,
          responsiblePersonName: responsible ? responsible.name : null,
          responsiblePersonEmail: responsible ? responsible.email : null,
        });

        if (args.photoUrl) {
          const imageRecord = await downloadAndAttachImage({
            db,
            storage,
            ctx,
            ownerKind: 'storage',
            ownerId: created.id,
            url: args.photoUrl,
            caption: args.name,
          });

          await updateStorageImage(db, ctx, created.id, {
            imageKey: imageRecord.url.replace(/^\/api\/files\//, ''),
            imageWidth: imageRecord.width,
            imageHeight: imageRecord.height,
          });

          const updated = await getStorageDetail(db, ctx, created.id);
          return jsonResult({
            storage: viewStorageDetail(updated, refsFor(ctx)),
            photoAttached: true,
            image: viewImage(imageRecord),
          });
        }

        const [view] = await storageSummaryViews(ctx, [created]);
        return jsonResult(view);
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_create_storage');
      }
    }
  );

  // 4. List places
  server.tool(
    'tavaranpaikka_list_places',
    'List places (shelves, cabinets, sections) optionally filtered by storage ID. Report settings show only which kinds and options are on; report recipients are not returned.',
    {
      storageId: z.string().optional().describe('UUID of the storage to filter by'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const places = await listPlaces(db, ctx, {
          storageId: args.storageId,
        });
        return jsonResult(places.map(viewPlace));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_list_places');
      }
    }
  );

  // 5. Get place detail
  server.tool(
    'tavaranpaikka_get_place',
    'Get details of a place and its location breadcrumb path. Items are listed with tavaranpaikka_list_items. Report recipients are not returned.',
    {
      placeId: z.string().describe('UUID of the place'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const place = await getPlaceById(db, scope(args.organizationId), args.placeId);
        return jsonResult(viewPlace(place));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_get_place');
      }
    }
  );

  // 6. Create place
  server.tool(
    'tavaranpaikka_create_place',
    'Create a new place (shelf, cabinet, bin) within a storage.',
    {
      storageId: z.string().describe('UUID of the storage room containing this place'),
      name: z.string().min(1).max(200).describe('Place name (e.g. "Hylly 3B" or "Laatikko A")'),
      description: z.string().max(2000).optional().describe('Description of the place'),
      parentPlaceId: z.string().optional().nullable().describe('UUID of the parent place if nested'),
      pinX: z.number().optional().nullable().describe('X coordinate percentage on storage image (0-100)'),
      pinY: z.number().optional().nullable().describe('Y coordinate percentage on storage image (0-100)'),
      pinLabel: z.string().optional().describe('Label shown next to map pin'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.name, args.description, args.pinLabel]);
        const created = await createPlace(db, ctx, {
          storageId: args.storageId,
          name: args.name,
          description: args.description || '',
          parentPlaceId: args.parentPlaceId ?? null,
          pinX: args.pinX ?? null,
          pinY: args.pinY ?? null,
          pinLabel: args.pinLabel || '',
        });
        return jsonResult(viewPlace(created));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_create_place');
      }
    }
  );

  // 7. List items
  server.tool(
    'tavaranpaikka_list_items',
    'Search and list items by query keyword, place ID, storage ID, or status. Lease holders are references ("self" or "name:..." style person references), not names.',
    {
      q: z.string().optional().describe('Search query matching item name, description, or category'),
      placeId: z.string().optional().describe('Filter items by place UUID'),
      storageId: z.string().optional().describe('Filter items by storage UUID'),
      status: z.enum(['ok', 'depleted', 'broken', 'retired']).optional().describe('Filter items by status'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const items = await listItems(db, ctx, {
          q: args.q,
          placeId: args.placeId,
          storageId: args.storageId,
          status: args.status,
        });
        const refs = refsFor(ctx);
        return jsonResult(items.map((item) => viewItem(item, refs)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_list_items');
      }
    }
  );

  // 8. Get item detail
  server.tool(
    'tavaranpaikka_get_item',
    'Get full item details with its photos, active QR code, lease status, and expiry. A lease holder is a person reference, not a name; the lease holder is "self" when it is the signed-in user.',
    {
      itemId: z.string().describe('UUID of the item'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const item = await getItemById(db, ctx, args.itemId);
        return jsonResult(viewItem(item, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_get_item');
      }
    }
  );

  // 9. Create item (with ImageHost MCP photo support)
  server.tool(
    'tavaranpaikka_create_item',
    'Create a new tracked inventory item. Supports ImageHost MCP by accepting a photo URL (e.g. presigned download URL); Tavaranpaikka downloads and stores the photo automatically.',
    {
      name: z.string().min(1).max(200).describe('Item name (e.g. "Kuumaliimapistooli" or "Ensiapupakkaus")'),
      placeId: z.string().optional().nullable().describe('UUID of the place where item is kept'),
      description: z.string().max(2000).optional().describe('Description or specifications of the item'),
      category: z.string().max(100).optional().describe('Category classification (e.g. "Työkalut", "Askartelu", "Ensiapu")'),
      status: z.enum(['ok', 'depleted', 'broken', 'retired']).default('ok').describe('Current condition status'),
      expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().describe('Expiration date in YYYY-MM-DD format (for first-aid supplies etc.)'),
      minQuantity: z.number().int().min(0).optional().nullable().describe('Minimum required quantity threshold'),
      leaseable: z.boolean().default(false).describe('Whether this item can be borrowed / leased out'),
      photoUrl: z
        .string()
        .url()
        .optional()
        .describe(
          'Photo URL (e.g. issued by ImageHost MCP via get_image_download_url). Tavaranpaikka will download and attach the photo directly.'
        ),
      photoCaption: z.string().max(200).optional().describe('Optional caption for the attached photo'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.name, args.description, args.category, args.photoCaption]);
        const item = await createItem(db, ctx, {
          name: args.name,
          placeId: args.placeId ?? null,
          description: args.description || '',
          category: args.category || '',
          status: args.status,
          expiresOn: args.expiresOn ?? null,
          minQuantity: args.minQuantity ?? null,
          leaseable: args.leaseable,
        });

        if (args.photoUrl) {
          const imageRecord = await downloadAndAttachImage({
            db,
            storage,
            ctx,
            ownerKind: 'item',
            ownerId: item.id,
            url: args.photoUrl,
            caption: args.photoCaption || args.name,
          });

          const reloadedItem = await getItemById(db, ctx, item.id);
          return jsonResult({
            item: viewItem(reloadedItem, refsFor(ctx)),
            photoAttached: true,
            image: viewImage(imageRecord),
          });
        }

        return jsonResult(viewItem(item, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_create_item');
      }
    }
  );

  // 10. Update item
  server.tool(
    'tavaranpaikka_update_item',
    'Update existing item details, condition status, expiration date, or category. Lease holders cannot be changed here; leasing is done in the app.',
    {
      itemId: z.string().describe('UUID of the item to update'),
      name: z.string().min(1).max(200).optional().describe('Updated name'),
      placeId: z.string().nullable().optional().describe('Updated place UUID'),
      description: z.string().max(2000).optional().describe('Updated description'),
      category: z.string().max(100).optional().describe('Updated category'),
      status: z.enum(['ok', 'depleted', 'broken', 'retired']).optional().describe('Updated status'),
      expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().describe('Updated expiration date (YYYY-MM-DD)'),
      minQuantity: z.number().int().min(0).nullable().optional().describe('Updated minimum quantity threshold'),
      leaseable: z.boolean().optional().describe('Updated leaseable flag'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const { itemId, organizationId, ...data } = args;
        const ctx = scope(organizationId);
        assertNoHiddenParts([data.name, data.description, data.category]);
        const updated = await updateItem(db, ctx, itemId, data);
        return jsonResult(viewItem(updated, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_update_item');
      }
    }
  );

  // 11. Move item
  server.tool(
    'tavaranpaikka_move_item',
    'Move an item to a different place or storage location.',
    {
      itemId: z.string().describe('UUID of the item to move'),
      placeId: z.string().nullable().describe('UUID of destination place, or null to unassign'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const moved = await moveItem(db, ctx, args.itemId, args.placeId);
        return jsonResult(viewItem(moved, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_move_item');
      }
    }
  );

  // 12. Add photo to item from URL (ImageHost MCP support)
  server.tool(
    'tavaranpaikka_add_item_photo',
    'Download and attach a photo to an item using a photo URL (e.g. 1-hour presigned URL from ImageHost MCP get_image_download_url). Tavaranpaikka fetches the image directly, optimizes it into WebP, and stores it.',
    {
      itemId: z.string().describe('UUID of the item to attach the photo to'),
      photoUrl: z
        .string()
        .url()
        .describe(
          'HTTP/HTTPS URL of the photo (e.g. from ImageHost MCP get_image_download_url). Tavaranpaikka downloads the image itself.'
        ),
      caption: z.string().max(200).optional().describe('Optional caption for this photo'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.caption]);
        // Ensure item exists
        await getItemById(db, ctx, args.itemId);

        const imageRecord = await downloadAndAttachImage({
          db,
          storage,
          ctx,
          ownerKind: 'item',
          ownerId: args.itemId,
          url: args.photoUrl,
          caption: args.caption || '',
        });

        const reloadedItem = await getItemById(db, ctx, args.itemId);
        return jsonResult({
          success: true,
          image: viewImage(imageRecord),
          item: viewItem(reloadedItem, refsFor(ctx)),
        });
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_add_item_photo');
      }
    }
  );

  // 13. Add photo to storage from URL (ImageHost MCP support)
  server.tool(
    'tavaranpaikka_add_storage_photo',
    'Download and attach a photo or floorplan map to a storage room/kit using an image URL.',
    {
      storageId: z.string().describe('UUID of the storage'),
      photoUrl: z
        .string()
        .url()
        .describe('HTTP/HTTPS URL of the photo to download and attach to the storage'),
      caption: z.string().max(200).optional().describe('Optional caption for the photo'),
      setAsPrimaryMap: z.boolean().default(false).describe('Set this image as the primary map for placing pins'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.caption]);
        const detail = await getStorageDetail(db, ctx, args.storageId);

        const imageRecord = await downloadAndAttachImage({
          db,
          storage,
          ctx,
          ownerKind: 'storage',
          ownerId: args.storageId,
          url: args.photoUrl,
          caption: args.caption || '',
        });

        if (args.setAsPrimaryMap || !detail.hasImage) {
          await updateStorageImage(db, ctx, args.storageId, {
            imageKey: imageRecord.url.replace(/^\/api\/files\//, ''),
            imageWidth: imageRecord.width,
            imageHeight: imageRecord.height,
          });
        }

        const updatedDetail = await getStorageDetail(db, ctx, args.storageId);
        return jsonResult({
          success: true,
          image: viewImage(imageRecord),
          storage: viewStorageDetail(updatedDetail, refsFor(ctx)),
        });
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_add_storage_photo');
      }
    }
  );

  // 14. Resolve code (scan QR)
  server.tool(
    'tavaranpaikka_resolve_code',
    'Look up and resolve a QR / Crockford base32 code to its target item, place, or storage. Open reports are listed without their notes (hasNote says whether there is one); read the notes in the app.',
    {
      code: z.string().describe('The code text printed on sticker or scanned (e.g. "4K7N9M2P")'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId, 'member');
        const resolution = await resolvePublicCode(db, ctx, args.code);
        return jsonResult(await codeViews(ctx, resolution));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_resolve_code');
      }
    }
  );

  // 15. Issue code
  server.tool(
    'tavaranpaikka_issue_code',
    'Issue a new unique Crockford base32 code with check character for an item, place, or storage.',
    {
      kind: z.enum(['item', 'place', 'storage']).describe('Target entity kind'),
      targetId: z.string().describe('UUID of the item, place, or storage'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const codeRecord = await issueCode(db, scope(args.organizationId), args.kind, args.targetId);
        return jsonResult(viewCodeRecord(codeRecord));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_issue_code');
      }
    }
  );

  // 16. Record inspection
  server.tool(
    'tavaranpaikka_record_inspection',
    'Record an inspection for a first-aid kit or storage room, resetting its inspection due date.',
    {
      storageId: z.string().describe('UUID of the storage'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const updated = await recordInspection(db, ctx, args.storageId, 'mcp-agent');
        return jsonResult(viewStorageDetail(updated, refsFor(ctx)));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_record_inspection');
      }
    }
  );

  // 17. List reports
  server.tool(
    'tavaranpaikka_list_reports',
    'List issue reports (depleted supplies, broken tools, expired first-aid items). The reporter is a person reference ("self" or "person:XXXXXXXX") or null. Notes are not returned (hasNote says whether there is one); read them in the app.',
    {
      status: z.enum(['open', 'acknowledged', 'resolved', 'dismissed']).optional().describe('Filter by report status'),
      storageId: z.string().optional().describe('Filter by storage UUID'),
      kind: z.enum(['depleted', 'broken', 'expired', 'other']).optional().describe('Filter by report kind'),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        const reports = await listReports(db, ctx, {
          status: args.status,
          storageId: args.storageId,
          kind: args.kind,
        });
        return jsonResult(await reportViews(ctx, reports));
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_list_reports');
      }
    }
  );

  // 18. Create report
  server.tool(
    'tavaranpaikka_create_report',
    'Submit an issue report about a depleted, broken, or expired item in a place. The report is filed as "MCP Agent"; reporter names are not accepted here. The note is not returned; read it in the app.',
    {
      placeId: z.string().describe('UUID of the place where issue is located'),
      kind: z.enum(['depleted', 'broken', 'expired', 'other']).describe('Type of problem'),
      itemId: z.string().optional().nullable().describe('UUID of affected item if specific'),
      note: z.string().max(500).optional().describe('Detailed description of the issue'),
      reporterName: refusedInput(REMOVED_REPORTER_MESSAGE),
      organizationId: z.string().optional().describe('Optional organization ID override'),
    },
    async (args) => {
      try {
        const ctx = scope(args.organizationId);
        assertNoHiddenParts([args.note]);
        const report = await createPublicReport(
          db,
          ctx,
          args.placeId,
          {
            kind: args.kind,
            itemId: args.itemId ?? null,
            note: args.note || '',
            name: MCP_REPORTER_NAME,
          },
          'mcp-agent-hash',
          null
        );
        const [view] = await reportViews(ctx, [report]);
        return jsonResult(view);
      } catch (err) {
        return errorResult(err, 'tavaranpaikka_create_report');
      }
    }
  );

  return server;
}
