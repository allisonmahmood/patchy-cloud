# Temporary tier 1 publication prototype

This throwaway prototype explores whether reviewing a small artifact, publishing
it, and opening it in a private company cloud explains Patchy's complete journey.
It is the temporary-publication candidate for [#1804](https://github.com/allisonmahmood/patchy-cloud/issues/1804).

Run from the repository root:

```sh
python3 -m http.server 4182 --bind 127.0.0.1 --directory packages/portal/prototypes
```

Open <http://127.0.0.1:4182/tier1-publication.html>. The file also opens directly
without a server. No dependencies, accounts, keys, network requests, or build are
needed. The beta link is an ordinary outbound link; the mock itself makes no API calls.

| Behavior            | What this prototype does                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Build               | Prepares a fixed equipment-request tracker. No model runs.                                                       |
| Edit                | Adds or removes a department filter in a separate draft revision.                                                |
| Publication         | Copies the draft into an in-memory version and shows its local demo address. No upload or real patch is created. |
| Company cloud       | Lists the published tool in a working demo workspace.                                                            |
| Tool use            | Adds sample requests, changes approval status, and filters the list.                                             |
| Access              | Simulates an owner, allowed colleague, and refused outsider. This does not authenticate anyone.                  |
| Update and rollback | Publishes another version and switches the live version without changing sample request data.                    |
| Failure             | Prototype controls can fail the next publication. The prior live version stays unchanged.                        |
| Expiry              | Ends access after 15 minutes, or immediately through prototype controls.                                         |
| Reset               | Replaces the in-memory session. Refreshing also starts over.                                                     |

The inspector under **Prototype controls and state** exposes phase, draft and
published revisions, available versions, sample persona, request count, and expiry.

Only the browser presentation and sample-data interactions are functional.
Publication, ownership, private access, expiry enforcement, and generation are
simulations. They establish no production isolation or retention guarantee. The
local address is a browser hash, not a private link that can be shared. No content
is saved in local storage or written to Patchy. The file is deliberately outside
production routing and must be reimplemented and verified before production use.

The user requested one candidate per PR, so this file intentionally has one
complete direction rather than a three-variant switcher. The companion PR explores
a restricted conversational builder with demo deployment.
