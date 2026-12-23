# Review checklist: replication-backend

This service decides which records a client may see and change. A wrong decision exposes
records, or makes clients delete their local copy or files on the server (the reason for #423).
Almost every PR here is a risky change in the sense of the shared checklist.

These are the checks specific to this repository, on top of `AGENTS.md` and the shared
checklist in ndb-core. They come from the reviews of the permission, attachment and login fixes
from #423 on and from earlier review comments. PR and issue numbers are only examples.

## Permissions

1. **Same decision on every path.** The same user, action and document must get the same answer
   whichever endpoint is used. For a changed rule, go through all of them:
   - write: `PUT`, `DELETE`, `PUT` with `_deleted`, `_bulk_docs`, single attachments, `_design`,
     `_index`
   - read: single document, `_changes` (also longpoll), `_bulk_get`, `_all_docs`, `_find`,
     views, attachments

   A check in a single controller is usually missing in another one: it belongs in the shared
   permission or write service (#444, #451, #452).

2. **All kinds of users.** Admin, conditional rules, inverted rules (`cannot`), rules limited to
   `fields`, anonymous, service accounts without a user entity, and requests with several
   credentials at once. Field-limited rules take their own path through a write (#449).
3. **"Lost access" makes clients delete.** `_changes` lists documents in `lostPermissions`, and
   ndb-core then removes its local copy. Anything that wrongly turns a decision into "denied"
   for a moment (a failed lookup, missing roles or projects, an anonymous request) can end up
   there (#426, #438).

## Requests to CouchDB

4. **The checked document is the one CouchDB uses.** Ids and database names are encoded exactly
   once, in `buildCouchdbPath`, and no id or name from a request goes into a CouchDB URL by hand. Try ids with `+`, `%`,
   a space, `/`, `..` and `é` (#442, #445).
5. **An unusable answer is not an empty one.** A lookup that fails, or succeeds without the
   expected `rows`, must stop the request. `?? []` turns it into "the document does not exist"
   (#441, #448). Also check rows for deleted (`{ rev, deleted: true }`) and missing documents (#450).
6. **All ways to name a revision.** `If-Match`, `?rev=`, `_rev` and `_revisions` in the body, and
   `new_edits: false`. A normal write with a stale revision must end in a 409, not in an overwrite.
   With `new_edits: false` CouchDB never reports a conflict, so check what happens instead
   (#448, #449).
7. **Between check and write.** Another client can change the document in between. Say what
   happens then. A normal write is safe if the revision of the request is passed on.
8. **Status codes the client can act on.** 401 makes ndb-core log in again, 502 and 503 count as a
   connection problem and are retried, 409 makes the save fail with a conflict error. So an outage of CouchDB or Keycloak must
   not become a 401, nor a client mistake a 5xx (#407, #426).

## Attachments databases

9. **The record decides.** Permissions for a document in `<db>-attachments` are those of its
   record in `<db>`. Check a record that is missing, deleted, or created after its file (#442, #444).
10. **Files are easily lost.** Writing a whole attachments document drops every file it does not
    list. Only creating it is allowed, single files go through the attachment endpoint
    (#423, #441, #448). Automatic deletions check the current state right before they run, and
    "Undo" in the app must still work (#450).

## Streams, audit and operation

11. **Streams.** Check an error in the middle of the answer, a client that disconnects (not a
    Sentry error), a slow client, characters split between two chunks, the memory for one batch
    including files (#458), and a request body the body parser has already read (#321, #453).
12. **Audit and side effects on every write.** A new or changed way to write also writes the audit
    entry and starts the attachment cleanup, also if the client disconnects before the answer
    (#447, #451).
13. **Startup and logs.** A failed startup ends the process instead of leaving a container that
    does not listen (#412). An error object is logged readably, not as `[object Object]` (#257).
    Similar failures share one Sentry issue (#294).
14. **Comments mention issues only for an open TODO** (#257).

## Tests and proof

15. **The mock is not CouchDB.** `test/utils/mock-couchdb.ts` covers only part of its behaviour,
    e.g. it never checks revisions, neither for `PUT` nor in `_bulk_docs`. Ask whether a passing e2e test proves the
    claim. If a finding or a fix depends on what CouchDB does, try it on a real one in a throwaway
    container (`couchdb:3.5`, never a shared system), or write "not tried on a real CouchDB".
16. **The test fails without the fix.** For a permission or data-loss fix, undo the changed line in
    a separate worktree and see the test fail:
    `NODE_OPTIONS=--experimental-vm-modules npx jest <file>` (e2e: `--config ./test/jest-e2e.json`).
17. **Clients outside this repository.** Look for callers that rely on the old behaviour: sync and
    online-only mode in ndb-core, public forms without a login, the ndb-core CLI, and
    aam-services. If a request is refused that used to work, the PR description names it under
    behaviour changes.
