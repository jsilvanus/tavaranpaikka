# MCP: personal data

The MCP server is for AI clients. An AI client sees **references** to people, never their names, emails, phone numbers or account ids. The web app and the REST API are unchanged and still show people as before.

## What an AI sees instead

| Field | Shown to the AI as |
| --- | --- |
| Responsible person of a storage | `self` (the signed-in user) or `person:XXXXXXXX` |
| Creator of a storage | `self` or `person:XXXXXXXX` |
| Lease holder of an item (`leasedTo`) | `self` or `person:XXXXXXXX`; `leasedAt` stays |
| Reporter of a report | `self`, `person:XXXXXXXX`, or `null` (no reporter, or made by the MCP agent) |
| Report note | not returned. `hasNote` says whether there is one |
| Report recipients (email addresses in a place's report settings) | not returned. Only the kinds and the options (`allowNote`, `allowPhoto`, `askName`, `requireSignin`) |
| Name, description, category, label, quantity note, caption, overlay label | the text, with contact details masked |

Free text is masked with these rules (`maskContacts` in `server/src/mcp/people.js`):

- email addresses become `[email hidden]`
- phone numbers become `[phone hidden]`
- Finnish personal identity codes (for example `010190-987Z`) become `[id hidden]`
- UUIDs, ISO dates (`2026-12-27`), `d.m.yyyy` dates and time ranges (`08.00-16.00`) are kept

Other fields, such as ids, status, counts, dates, quantities, image URLs and image sizes, are returned as they are.

## How references work

- Format: `person:` plus 8 Crockford base32 characters. It is the first 40 bits of `HMAC-SHA-256(key, JSON.stringify([organisationId, viewerSubject, person]))`.
- `key = HMAC-SHA-256(SESSION_SECRET, "tavaranpaikka mcp person reference v1")`.
- Nothing is stored. No session id is issued.
- The person string is the account subject if there is one, else the email, else the name (`sub:`, `email:` or `name:` prefix). It is trimmed, Unicode NFC normalised, lower cased and has its whitespace collapsed.
- The same viewer, organisation and person give the same reference, so the summary, the detail and `createdBy` all agree. Another viewer or another organisation gets a different reference.
- `self` is returned when the person's subject equals the signed-in user's subject, or the email equals the signed-in user's email.

References are not names. An AI cannot turn one back into a name, and cannot compute one without the server secret.

## Inputs

- `tavaranpaikka_create_storage` accepts `responsiblePerson: "self"`. It stores the signed-in user as the responsible person, as a Tunnus account, the same way the web app does. Any other responsible person is set in the app.
- The stdio CLI (`npm run mcp`) has no signed-in user, so `"self"` is refused there.
- Names and emails of responsible people (`responsiblePersonName`, `responsiblePersonEmail`) and reporter names (`reporterName`) are no longer accepted. A caller who still sends them gets an error that says to set them in the app. The value is not echoed.
- A write whose free text contains `[email hidden]`, `[phone hidden]` or `[id hidden]` is refused: "text contains a hidden part; leave the field out or edit it in the web app". This stops an AI from overwriting a real value with a mask.
- The report created by an MCP call is filed as `MCP Agent`.

## Errors

- Messages the app wrote on purpose (its own `AppError` messages, such as "Item not found") and validation messages pass through, with contact details masked.
- Any other failure (database, network, upstream) becomes one generic message: "The operation failed. Check the data in the app and try again."
- The original error is logged on the server with the tool name, the error name and the error code only, never the message, because database messages can contain the values that were being written.

## Known limits

- **Search matches the stored text.** The `q` filter of the list tools runs on the stored text, so a search for an address that is masked in a description still finds the item. The search result shows the masked text, but the match itself is not hidden.
- **Names in free text are not detected.** Only emails, phone numbers and personal identity codes are masked. A staff member who writes a person's name into a description or a caption will have that name returned.
- **Only the MCP endpoint is covered.** The web app, the REST API, exports, PDFs and labels still show people as before.
- **References are stable per viewer.** The same AI client, signed in as the same user, can see that two results name the same person. That is intended: it lets it follow one person through a conversation. It does not reveal who the person is.
- **Changing `SESSION_SECRET` changes every reference.** Old references stop matching; nothing breaks, but an AI that stored a reference must look the person up again.
- **Report notes are not returned at all.** They are written by anyone who scans a sticker, so they are not passed to an AI. Staff read them in the app.
- **The anonymous discovery mode lists tool names, descriptions and schemas only.** No data is returned without a token.
- **Image URLs and file paths are returned.** They point to the app's own image endpoint and do not name people, but an image may show people. Image captions are masked.
- **Photos are not checked for faces or names.**
- **The mask patterns are a best effort.** A contact written in an unusual form (for example with letters for digits, or split across lines) can pass. The mask is a guard, not a guarantee.

## For developers: adding a field

1. A result is built only in `server/src/mcp/views.js`. Add the field there, by name, with the right mask: `maskContacts` for free text, a reference for a person.
2. A person column the repositories do not return is read in `server/src/mcp/personRows.js`, by id, and passed to the view. Do not change the REST output to carry it.
3. Never spread a repository row or service object into a tool result or a resource.
4. A new text input that is written to the database must be checked with `assertNoHiddenParts`.
5. Add the seeded value to `server/test/mcp-personal-data.test.js` (`SEEDS`) and seed it in `seedData`. The test fails if the value appears in any response, for any role.
6. Unit tests for the references and the masks are in `server/test/mcp-people.test.js`.

## Tools and resources

Tools (all take an optional `organizationId`):

- Storages: `tavaranpaikka_list_storages`, `tavaranpaikka_get_storage`, `tavaranpaikka_create_storage`, `tavaranpaikka_record_inspection`, `tavaranpaikka_add_storage_photo`
- Places: `tavaranpaikka_list_places`, `tavaranpaikka_get_place`, `tavaranpaikka_create_place`
- Items: `tavaranpaikka_list_items`, `tavaranpaikka_get_item`, `tavaranpaikka_create_item`, `tavaranpaikka_update_item`, `tavaranpaikka_move_item`, `tavaranpaikka_add_item_photo`
- Codes: `tavaranpaikka_resolve_code` (needs `member`), `tavaranpaikka_issue_code`
- Reports: `tavaranpaikka_list_reports`, `tavaranpaikka_create_report`

Resources: `tavara://storages`, `tavara://storages/{storageId}`, `tavara://items/{itemId}`, `tavara://codes/{code}`.
