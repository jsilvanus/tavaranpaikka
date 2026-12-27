import { createHmac } from 'node:crypto';
import { badRequest } from '../errors.js';

/**
 * Personal data in the MCP tools (docs/mcp-personal-data.md). An AI client sees person
 * references (`person:XXXXXXXX`, or `self` for the signed-in user) instead of names,
 * emails and account ids, and contact details in free text are masked. The web UI and
 * the REST API do not use this module.
 *
 * Field-by-field result building lives in views.js; this module only makes the
 * references and masks the text.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PERSON_REFERENCE_LABEL = 'tavaranpaikka mcp person reference v1';
const SELF = 'self';

/** Text that the masks leave in place of a hidden contact. A write containing one is refused. */
const HIDDEN_PARTS = ['[email hidden]', '[phone hidden]', '[id hidden]'];

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * The first 40 bits of `bytes` as 8 Crockford base32 characters.
 * @param {Buffer} bytes
 * @returns {string}
 */
function crockford40(bytes) {
  let value = 0;
  let bits = 0;
  let out = '';
  for (const byte of bytes.subarray(0, 5)) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/**
 * Normalise a person string: trim, Unicode NFC, lower case, collapsed whitespace.
 * @param {string} text
 * @returns {string}
 */
export function normalisePersonText(text) {
  return String(text).normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * The string a person is identified by: the account subject if there is one, else the
 * email, else the free-text name. The prefix keeps the three kinds apart.
 * @param {{ sub?: string | null, email?: string | null, name?: string | null }} person
 * @returns {string | null}
 */
export function personString(person) {
  if (person.sub && String(person.sub).trim()) return `sub:${normalisePersonText(person.sub)}`;
  if (person.email && String(person.email).trim()) return `email:${normalisePersonText(person.email)}`;
  if (person.name && String(person.name).trim()) return `name:${normalisePersonText(person.name)}`;
  return null;
}

/**
 * Person references for one viewer in one organisation. Nothing is stored: a reference
 * is derived from the server secret, so the same person gets the same reference for the
 * same viewer and organisation, and a different one for anyone else.
 *
 * @param {{
 *   sessionSecret: string,
 *   organizationId: string,
 *   viewer: { sub: string, email?: string | null }
 * }} options
 */
export function createPersonRefs({ sessionSecret, organizationId, viewer }) {
  const key = hmac(String(sessionSecret), PERSON_REFERENCE_LABEL);
  const viewerEmail = viewer.email ? normalisePersonText(viewer.email) : null;

  /**
   * True when the person is the signed-in user (same account subject, or same email).
   * @param {{ sub?: string | null, email?: string | null }} person
   */
  function isViewer(person) {
    if (person.sub && viewer.sub && String(person.sub) === String(viewer.sub)) return true;
    if (person.email && viewerEmail && normalisePersonText(person.email) === viewerEmail) return true;
    return false;
  }

  return {
    /**
     * The reference for a person, `self` for the signed-in user, or null when the person
     * has no identifying data at all.
     * @param {{ sub?: string | null, email?: string | null, name?: string | null } | null | undefined} person
     * @returns {string | null}
     */
    ref(person) {
      if (!person) return null;
      if (isViewer(person)) return SELF;
      const text = personString(person);
      if (!text) return null;
      const digest = hmac(key, JSON.stringify([organizationId, viewer.sub, text]));
      return `person:${crockford40(digest)}`;
    },
  };
}

/** Contact details in free text: UUIDs, dates and time ranges are kept; emails, phone numbers and personal identity codes hidden. */
const UUID = '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';
const ISO_DATE = '\\d{4}-\\d{2}-\\d{2}';
const FI_DATE = '\\d{1,2}\\.\\d{1,2}\\.\\d{4}';
/** Opening hours such as 08.00-16.00, klo 09.00 - 15.00 or 08.00–16.00; no digit may follow. */
const TIME_RANGE = '\\d{1,2}\\.\\d{2}\\s*[-\\u2013]\\s*\\d{1,2}\\.\\d{2}(?!\\d)';
/** Letters, digits and underscore, for words in the Unicode sense (so "mäkinen" counts). */
const WORD = '\\p{L}\\p{N}_';
const EMAIL = `[${WORD}._%+-]+@[${WORD}-]+(?:\\.[${WORD}-]+)*\\.\\p{L}{2,}`;
/** One digit, with any run of separators before it (`/` is not one). */
const DIGIT = '(?:[ ()\\-.]*\\d)';
const PHONE = `(?<![${WORD}-])(?:\\+${DIGIT}{7,15}|00${DIGIT}{5,13}|\\(0${DIGIT}{6,14}|0${DIGIT}{6,14})(?![${WORD}-])`;
/** Finnish personal identity code: DDMMYY, century sign, three digits, check character. */
const PERSONAL_ID = `(?<![${WORD}])\\d{6}[-+A-FU-Y]\\d{3}[0-9A-Z](?![${WORD}])`;
const CONTACT = new RegExp(
  `(?<keep>${UUID}|${ISO_DATE}|${FI_DATE}|${TIME_RANGE})|(?<id>${PERSONAL_ID})|(?<email>${EMAIL})|(?<phone>${PHONE})`,
  'gu',
);

/**
 * Masks email addresses, personal identity codes and phone numbers in free text.
 * UUIDs, ISO dates, d.m.yyyy dates and time ranges are kept.
 * @param {string | null | undefined} text
 * @returns {string}
 */
export function maskContacts(text) {
  if (text === null || text === undefined) return '';
  return String(text).replace(CONTACT, (match, ...args) => {
    const groups = /** @type {{ keep?: string, id?: string, email?: string }} */ (args[args.length - 1]);
    if (groups.keep !== undefined) return match;
    if (groups.id !== undefined) return '[id hidden]';
    if (groups.email !== undefined) return '[email hidden]';
    return '[phone hidden]';
  });
}

/**
 * Masks every string inside a JSON-like value (used for geometry and other nested data).
 * @param {unknown} value
 * @returns {unknown}
 */
export function maskDeep(value) {
  if (typeof value === 'string') return maskContacts(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = maskDeep(inner);
    return out;
  }
  return value;
}

/**
 * True when the text already contains a mask. Such text would overwrite the real value.
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasHiddenPart(text) {
  return typeof text === 'string' && HIDDEN_PARTS.some((part) => text.includes(part));
}

/**
 * Refuses a write whose free text contains a mask.
 * @param {unknown[]} values
 * @throws {import('../errors.js').AppError} 400 HIDDEN_PART
 */
export function assertNoHiddenParts(values) {
  if (values.some(hasHiddenPart)) {
    throw badRequest(
      'text contains a hidden part; leave the field out or edit it in the web app',
      'HIDDEN_PART',
    );
  }
}
