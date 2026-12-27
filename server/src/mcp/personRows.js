import { requireOrgId } from '../repositories/helpers.js';

/**
 * Person columns the repositories do not return (the REST output stays as it is).
 * The MCP layer reads them here, by id, and hands them to views.js, which turns them
 * into references. Nothing read here goes into a tool result as it is.
 */

/**
 * @param {number} count
 * @param {number} [offset=2]
 * @returns {string} `$2, $3, ...`
 */
function placeholders(count, offset = 2) {
  return Array.from({ length: count }, (_, idx) => `$${idx + offset}`).join(', ');
}

/**
 * Responsible person and creator of storages, keyed by storage id.
 * The shape mirrors getStorageDetail: a responsible person needs a name, a creator needs a subject.
 * @param {import('../db.js').DbClient} db
 * @param {import('../types.js').RequestContext} ctx
 * @param {string[]} storageIds
 * @returns {Promise<Map<string, { responsiblePerson: { sub: string | null, name: string, email: string | null } | null, createdBy: { sub: string, name: string | null, email: string | null } | null }>>}
 */
export async function storagePersonColumns(db, ctx, storageIds) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  if (storageIds.length === 0) return byId;
  const orgId = requireOrgId(ctx);
  const res = await db.query(
    `SELECT id, responsible_person_sub, responsible_person_name, responsible_person_email,
            created_by_sub, created_by_name, created_by_email
     FROM storages
     WHERE organization_id = $1 AND id IN (${placeholders(storageIds.length)})`,
    [orgId, ...storageIds]
  );
  for (const row of res.rows) {
    byId.set(row.id, {
      responsiblePerson: row.responsible_person_name
        ? {
            sub: row.responsible_person_sub || null,
            name: row.responsible_person_name,
            email: row.responsible_person_email || null,
          }
        : null,
      createdBy: row.created_by_sub
        ? {
            sub: row.created_by_sub,
            name: row.created_by_name || null,
            email: row.created_by_email || null,
          }
        : null,
    });
  }
  return byId;
}

/**
 * Reporter subject and name of reports, keyed by report id.
 * @param {import('../db.js').DbClient} db
 * @param {import('../types.js').RequestContext} ctx
 * @param {string[]} reportIds
 * @returns {Promise<Map<string, { sub: string | null, name: string | null }>>}
 */
export async function reportReporterColumns(db, ctx, reportIds) {
  /** @type {Map<string, { sub: string | null, name: string | null }>} */
  const byId = new Map();
  if (reportIds.length === 0) return byId;
  const orgId = requireOrgId(ctx);
  const res = await db.query(
    `SELECT id, reporter_sub, reporter_name
     FROM reports
     WHERE organization_id = $1 AND id IN (${placeholders(reportIds.length)})`,
    [orgId, ...reportIds]
  );
  for (const row of res.rows) {
    byId.set(row.id, { sub: row.reporter_sub || null, name: row.reporter_name || null });
  }
  return byId;
}
