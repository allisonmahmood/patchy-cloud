# Restricted live-build demo mock

This throwaway standalone mock explores whether a guided builder makes the full
**build a tool → deploy it → use it in a private company cloud** journey clear.
It is one of two separately reviewed candidates for [#1804](https://github.com/allisonmahmood/patchy-cloud/issues/1804).

From the repository root:

```sh
python3 -m http.server 4181 --bind 127.0.0.1 --directory packages/portal/prototypes
```

Open <http://127.0.0.1:4181/restricted-live-build.html>. The self-contained file also
opens directly in a browser. No install or account is needed.

Build the equipment tracker, add a department filter or highlight expensive
requests, and deploy. Open the tool from Brightline's demo cloud. Add requests,
approve and reopen them, filter them, and try a sample teammate or outsider.
Unpublished edits remain separate from the deployed snapshot.

| Behavior                | What this mock does                                                       |
| ----------------------- | ------------------------------------------------------------------------- |
| Model build and edits   | Simulated, with a small set of recognized requests                        |
| Deployment              | Simulated snapshot into an in-memory demo workspace                       |
| Tool interactions       | Working add, filter, approve, and reopen operations on sample data        |
| Company access          | Simulated personas, not authentication or an authorization boundary       |
| Visitor state           | In memory in this document; no shared server, storage, or real company    |
| Reset and expiry        | Clear results and discard late callbacks; reset preserves remaining calls |
| Production continuation | Opens the existing private-beta waitlist                                  |

Expand **Prototype controls & state** for unavailable-build/deploy cases,
unsupported requests, manual expiry, reset, and an inspector. Reload starts a new
local prototype session. Sessions expire after 15 minutes while the document runs;
this is not a server-enforced lifetime or a production spending limit.

This mock does not prove model quality, actual publication, private access, or
conversion. It adds no production route, API, package, or dependency. Its standalone
styles borrow Patchy's palette and visual language; production integration would
use the maintained UI components. No design has been selected for production.
