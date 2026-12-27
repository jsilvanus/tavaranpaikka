import { maskContacts, maskDeep } from './people.js';

/**
 * Allowlist views for MCP results (docs/mcp-personal-data.md). Every result that tools or
 * resources return is built here, field by field. A field added to a repository stays out
 * of the MCP output until it is added below.
 *
 * Person fields become references (see people.js). Free text is masked with maskContacts.
 */

/** Name the MCP reporter gets on reports it creates. Reports with this name show no reporter. */
export const MCP_REPORTER_NAME = 'MCP Agent';

/**
 * @typedef {ReturnType<import('./people.js').createPersonRefs>} PersonRefs
 */

/**
 * @param {Record<string, any> | null | undefined} config
 */
function viewReportConfig(config) {
  const source = config || {};
  /** @type {Record<string, unknown>} */
  const out = {};
  if (source.kinds !== undefined) out.kinds = source.kinds;
  if (source.allowNote !== undefined) out.allowNote = Boolean(source.allowNote);
  if (source.allowPhoto !== undefined) out.allowPhoto = Boolean(source.allowPhoto);
  if (source.askName !== undefined) out.askName = Boolean(source.askName);
  if (source.requireSignin !== undefined) out.requireSignin = Boolean(source.requireSignin);
  return out;
}

/**
 * @param {Record<string, any>} overlay
 */
function viewOverlay(overlay) {
  return {
    id: overlay.id,
    targetKind: overlay.targetKind,
    targetId: overlay.targetId ?? null,
    shape: overlay.shape,
    coords: maskDeep(overlay.coords || {}),
    label: maskContacts(overlay.label || ''),
    color: overlay.color,
  };
}

/**
 * @param {Record<string, any>} image an OwnerImage
 */
export function viewImage(image) {
  return {
    id: image.id,
    url: image.url,
    width: image.width ?? null,
    height: image.height ?? null,
    caption: maskContacts(image.caption || ''),
    sortOrder: image.sortOrder ?? 0,
    overlays: (image.overlays || []).map(viewOverlay),
  };
}

/**
 * @param {Record<string, any>} entry
 */
export function viewEntry(entry) {
  return {
    id: entry.id,
    placeId: entry.placeId,
    name: maskContacts(entry.name),
    quantityNote: maskContacts(entry.quantityNote || ''),
    quantity: entry.quantity ?? null,
    minQuantity: entry.minQuantity ?? null,
    expiresOn: entry.expiresOn ?? null,
    status: entry.status,
    sortOrder: entry.sortOrder ?? 0,
  };
}

/**
 * An item. `leasedTo` is a name typed by a keeper, so it becomes a reference.
 * @param {Record<string, any>} item
 * @param {PersonRefs} refs
 */
export function viewItem(item, refs) {
  /** @type {Record<string, any>} */
  const out = {
    id: item.id,
    placeId: item.placeId ?? null,
    name: maskContacts(item.name),
    description: maskContacts(item.description || ''),
    category: maskContacts(item.category || ''),
    status: item.status,
    expiresOn: item.expiresOn ?? null,
    minQuantity: item.minQuantity ?? null,
    code: item.code ?? null,
    leaseable: Boolean(item.leaseable),
    leasedTo: refs.ref(item.leasedTo ? { name: item.leasedTo } : null),
    leasedAt: item.leasedAt ?? null,
  };
  if (item.images) out.images = item.images.map(viewImage);
  return out;
}

/**
 * A place without its items and entries.
 * @param {Record<string, any>} place
 */
export function viewPlace(place) {
  return {
    id: place.id,
    storageId: place.storageId,
    parentPlaceId: place.parentPlaceId ?? null,
    name: maskContacts(place.name),
    description: maskContacts(place.description || ''),
    pinX: place.pinX ?? null,
    pinY: place.pinY ?? null,
    pinLabel: maskContacts(place.pinLabel || ''),
    path: (place.path || []).map((segment) => maskContacts(segment)),
    reportConfig: viewReportConfig(place.reportConfig),
  };
}

/**
 * A place with its items, entries and counts.
 * @param {Record<string, any>} placeDetail
 * @param {PersonRefs} refs
 */
export function viewPlaceDetail(placeDetail, refs) {
  return {
    ...viewPlace(placeDetail),
    items: (placeDetail.items || []).map((item) => viewItem(item, refs)),
    entries: (placeDetail.entries || []).map(viewEntry),
    counts: placeDetail.counts,
  };
}

/**
 * The responsible person and creator of a storage come from storagePersonColumns or from
 * a StorageDetail; both give the same reference for the same person.
 * @param {Record<string, any>} storage a StorageSummary or StorageDetail
 * @param {PersonRefs} refs
 * @param {{ responsiblePerson?: any, createdBy?: any } | undefined} persons
 */
export function viewStorageSummary(storage, refs, persons) {
  return {
    id: storage.id,
    name: maskContacts(storage.name),
    kind: storage.kind,
    description: maskContacts(storage.description || ''),
    hasImage: Boolean(storage.hasImage),
    hasLogo: Boolean(storage.hasLogo),
    publicListed: Boolean(storage.publicListed),
    responsiblePerson: refs.ref(persons?.responsiblePerson ?? null),
    createdBy: refs.ref(persons?.createdBy ?? null),
    inspectionIntervalDays: storage.inspectionIntervalDays ?? null,
    notifyBeforeDays: storage.notifyBeforeDays ?? null,
    lastInspectedAt: storage.lastInspectedAt ?? null,
    inspectionDue: Boolean(storage.inspectionDue),
    counts: storage.counts,
  };
}

/**
 * A storage with places, items, images and open report counts.
 * @param {Record<string, any>} detail a StorageDetail
 * @param {PersonRefs} refs
 */
export function viewStorageDetail(detail, refs) {
  return {
    ...viewStorageSummary(detail, refs, {
      responsiblePerson: detail.responsiblePerson,
      createdBy: detail.createdBy,
    }),
    imageUrl: detail.imageUrl ?? null,
    imageWidth: detail.imageWidth ?? null,
    imageHeight: detail.imageHeight ?? null,
    images: (detail.images || []).map(viewImage),
    code: detail.code ?? null,
    places: (detail.places || []).map((place) => viewPlaceDetail(place, refs)),
    openReports: (detail.openReports || []).map((row) => ({ kind: row.kind, count: row.count })),
  };
}

/**
 * A report. The note is written by whoever scans a sticker, so it is not returned; only
 * whether there is one. The reporter is a reference, or null when there is no reporter or
 * the MCP agent made the report.
 * @param {Record<string, any>} report
 * @param {PersonRefs} refs
 * @param {{ sub: string | null, name: string | null } | undefined} reporterColumns
 */
export function viewReport(report, refs, reporterColumns) {
  const sub = reporterColumns?.sub || null;
  const name = reporterColumns?.name ?? report.reporterName ?? null;
  const isMcpOnly = !sub && (!name || name === MCP_REPORTER_NAME);
  /** @type {Record<string, any>} */
  const out = {
    id: report.id,
    placeId: report.placeId,
    storageId: report.storageId ?? null,
    storageName: maskContacts(report.storageName || ''),
    placeName: maskContacts(report.placeName || ''),
    itemId: report.itemId ?? null,
    itemName: report.itemName ? maskContacts(report.itemName) : null,
    entryId: report.entryId ?? null,
    entryName: report.entryName ? maskContacts(report.entryName) : null,
    kind: report.kind,
    status: report.status,
    votes: report.votes,
    locale: report.locale,
    createdAt: report.createdAt ?? null,
    acknowledgedAt: report.acknowledgedAt ?? null,
    resolvedAt: report.resolvedAt ?? null,
    reporter: isMcpOnly ? null : refs.ref({ sub, name }),
    hasNote: Boolean(report.note),
  };
  if (report.deduplicated !== undefined) out.deduplicated = Boolean(report.deduplicated);
  return out;
}

/**
 * An open report as listed on a code resolution: no note, no reporter.
 * @param {Record<string, any>} report
 */
export function viewCodeOpenReport(report) {
  return {
    id: report.id,
    placeId: report.placeId,
    itemId: report.itemId ?? null,
    entryId: report.entryId ?? null,
    kind: report.kind,
    status: report.status,
    votes: report.votes,
    createdAt: report.createdAt ?? null,
    hasNote: Boolean(report.note),
  };
}

/**
 * @param {Record<string, any>} record a code record from issueCode
 */
export function viewCodeRecord(record) {
  return {
    code: record.code,
    kind: record.kind,
    targetId: record.targetId,
    createdAt: record.createdAt ?? null,
    printedAt: record.printedAt ?? null,
  };
}

/**
 * A code resolution. `storagePersons` is a map from storage id to the person columns.
 * @param {Record<string, any> | null} resolution
 * @param {PersonRefs} refs
 * @param {Map<string, any>} storagePersons
 */
export function viewCodeResolution(resolution, refs, storagePersons) {
  if (!resolution) return null;
  const storage = resolution.storage
    ? viewStorageSummary(resolution.storage, refs, storagePersons.get(resolution.storage.id))
    : null;
  return {
    kind: resolution.kind,
    storage,
    place: resolution.place ? viewPlace(resolution.place) : null,
    item: resolution.item ? viewItem(resolution.item, refs) : null,
    placeDetail: resolution.placeDetail ? viewPlaceDetail(resolution.placeDetail, refs) : null,
    openReports: (resolution.openReports || []).map(viewCodeOpenReport),
  };
}
