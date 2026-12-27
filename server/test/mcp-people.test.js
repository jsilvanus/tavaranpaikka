import { describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import {
  assertNoHiddenParts,
  createPersonRefs,
  hasHiddenPart,
  maskContacts,
  maskDeep,
  personString,
} from '../src/mcp/people.js';

const SECRET = 'unit-test-session-secret';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const REF_PATTERN = /^person:[0-9A-HJKMNP-TV-Z]{8}$/;

describe('person strings', () => {
  it('uses the account subject first, then email, then name', () => {
    expect(personString({ sub: 'sub-1', email: 'a@example.test', name: 'Nimi' })).toBe('sub:sub-1');
    expect(personString({ sub: null, email: 'A@Example.test', name: 'Nimi' })).toBe('email:a@example.test');
    expect(personString({ sub: null, email: null, name: 'Nimi' })).toBe('name:nimi');
    expect(personString({ sub: '  ', email: '', name: '' })).toBeNull();
  });

  it('normalises case, surrounding space and internal whitespace', () => {
    expect(personString({ name: '  Maija   Meikäläinen ' })).toBe(personString({ name: 'maija meikäläinen' }));
  });
});

describe('person references', () => {
  const viewer = { sub: 'viewer-sub', email: 'viewer@example.test' };

  it('gives the same reference for the same viewer, organisation and person', () => {
    const refs = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer });
    const person = { sub: 'other-sub', email: null, name: 'Other' };
    const first = refs.ref(person);
    expect(first).toMatch(REF_PATTERN);
    expect(refs.ref(person)).toBe(first);
    expect(createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer }).ref(person)).toBe(first);
  });

  it('gives another reference to another viewer or another organisation', () => {
    const person = { sub: 'other-sub', email: null, name: 'Other' };
    const base = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer }).ref(person);
    const otherViewer = createPersonRefs({
      sessionSecret: SECRET,
      organizationId: ORG_A,
      viewer: { sub: 'someone-else', email: null },
    }).ref(person);
    const otherOrg = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_B, viewer }).ref(person);
    expect(otherViewer).not.toBe(base);
    expect(otherOrg).not.toBe(base);
  });

  it('gives another reference under another server secret', () => {
    const person = { sub: 'other-sub', email: null, name: null };
    const a = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer }).ref(person);
    const b = createPersonRefs({ sessionSecret: 'another-secret', organizationId: ORG_A, viewer }).ref(person);
    expect(a).not.toBe(b);
  });

  it('returns self for the signed-in user, by subject or by email', () => {
    const refs = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer });
    expect(refs.ref({ sub: 'viewer-sub', email: null, name: 'Me' })).toBe('self');
    expect(refs.ref({ sub: null, email: 'VIEWER@example.test', name: null })).toBe('self');
    expect(refs.ref({ sub: 'someone', email: 'other@example.test', name: null })).toMatch(REF_PATTERN);
  });

  it('gives the same reference for the same name whatever its spelling', () => {
    const refs = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer });
    expect(refs.ref({ name: 'Maija  Meikäläinen' })).toBe(refs.ref({ name: ' maija meikäläinen' }));
  });

  it('returns null for no person and for a person with no identifying data', () => {
    const refs = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer });
    expect(refs.ref(null)).toBeNull();
    expect(refs.ref(undefined)).toBeNull();
    expect(refs.ref({ sub: null, email: null, name: '  ' })).toBeNull();
  });

  it('never contains the input text', () => {
    const refs = createPersonRefs({ sessionSecret: SECRET, organizationId: ORG_A, viewer });
    const ref = refs.ref({ sub: 'secret-subject-42', email: 'hidden@example.test', name: 'Hidden Name' });
    expect(ref).not.toContain('secret');
    expect(ref).not.toContain('hidden');
  });
});

describe('maskContacts', () => {
  it('masks email addresses', () => {
    expect(maskContacts('Yhteys: maija.meikalainen@example.test heti')).toBe('Yhteys: [email hidden] heti');
  });

  it('masks phone numbers in the usual forms', () => {
    expect(maskContacts('+358 40 123 4567')).toBe('[phone hidden]');
    expect(maskContacts('040 1234567')).toBe('[phone hidden]');
    expect(maskContacts('0401234567')).toBe('[phone hidden]');
    expect(maskContacts('(09) 123 4567')).toBe('[phone hidden]');
    expect(maskContacts('00358401234567')).toBe('[phone hidden]');
  });

  it('masks Finnish personal identity codes', () => {
    expect(maskContacts('Henkilötunnus 010190-123A ok')).toBe('Henkilötunnus [id hidden] ok');
    expect(maskContacts('010190+123B')).toBe('[id hidden]');
  });

  it('keeps UUIDs, ISO dates, d.m.yyyy dates and time ranges', () => {
    const text = '7c9e6679-7425-40de-944b-e07fc1f90ae7 2026-12-27 27.12.2026 08.00-16.00 klo 09.00 – 15.00';
    expect(maskContacts(text)).toBe(text);
  });

  it('keeps the rest of the text', () => {
    expect(maskContacts('Hylly 3B, laatikko A')).toBe('Hylly 3B, laatikko A');
    expect(maskContacts(null)).toBe('');
    expect(maskContacts(undefined)).toBe('');
  });

  it('masks every string inside nested data', () => {
    expect(maskDeep({ label: 'a@example.test', coords: { x: 10, y: [1, 2] } })).toEqual({
      label: '[email hidden]',
      coords: { x: 10, y: [1, 2] },
    });
  });
});

describe('hidden parts in writes', () => {
  it('detects the masks', () => {
    expect(hasHiddenPart('x [email hidden] y')).toBe(true);
    expect(hasHiddenPart('x [phone hidden]')).toBe(true);
    expect(hasHiddenPart('x [id hidden]')).toBe(true);
    expect(hasHiddenPart('plain text')).toBe(false);
    expect(hasHiddenPart(undefined)).toBe(false);
  });

  it('refuses a write that contains a mask, with the app message', () => {
    let caught;
    try {
      assertNoHiddenParts(['ok', 'uusi [email hidden]']);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect(caught.code).toBe('HIDDEN_PART');
    expect(caught.message).toBe(
      'text contains a hidden part; leave the field out or edit it in the web app',
    );
  });

  it('allows writes without a mask', () => {
    expect(() => assertNoHiddenParts(['Hylly 1', undefined, null, ''])).not.toThrow();
  });
});
