# Auth

Who a caller is: browser sessions, Clerk's on Patchy Cloud and a self-hosted instance's own, and viewers, user-owned machine tokens and agent connections, device login, client documents, consent and revocation. Auth draws the user and company behind each credential from [Companies](../companies/GLOSSARY.md); [Patches](../patches/GLOSSARY.md) uses the resulting identity without owning authentication.

## Language

**Purpose**:
What a person's credential is for. `build` is a machine token's and opens the CLI's API; `work` is an agent connection's and opens only Patchy MCP. A credential used at the wrong door is refused as unknown.
_Avoid_: scope (OAuth's word), token type

**Machine token**:
The `build` credential a machine holds to act as one user, shared by the agents on it and named for the machine. It expires 90 days after minting or after 30 idle days, whichever comes first; a version keeps the machine token that published it as provenance. A person sees it as a **computer** on Your agents.
_Avoid_: API key, personal access token, agent token (an agent has no identity of its own), machine or device in what a person reads

**Agent connection**:
One person's consent for one install of an MCP client, such as Claude or Codex, to use their company's patches as them through Patchy MCP: the `work` credential. Each consent makes a new one and replaces none. It lasts until its person disconnects it, 30 days pass without a call, a refresh token is reused, or the person is deactivated, and it works only while agent access is on. A person sees it as an **app** on Your agents, named for its client, since that is what they connected; a reconnect lists the same app twice until the old one ends.
_Avoid_: connection on its own (Integrations' company source), integration, app in code and docs (the client, not the connection), connector, grant

**Consent**:
The person's answer, in their signed-in browser, to a client asking to connect as them. It is asked every time and counts only for the account the page showed, for ten minutes after the page was shown. A yes records nothing but a code for that account, good for a minute and bound to the client, its redirect and its PKCE challenge; a no records nothing. Only the client's code exchange creates the agent connection, once: a replayed code ends the connection it made. Disconnect everything, deactivation and agent access off cancel a code not yet exchanged.
_Avoid_: authorization (the protocol), approval

**Client document**:
The JSON an MCP client publishes on its own site to name itself; its https URL is the client's id. Patchy fetches it when the client asks to connect, accepts it only when its `client_id` is that URL and it offers the `none` auth method, and sends an answer only to a redirect it lists. Patchy keeps no registrations and trusts no list of clients; a consent page shows the document's name and site.
_Avoid_: registration, client metadata on its own (any client's fields), trusted client

**Identity**:
The user, their company and role, and the machine or agent connection acting for them on a bearer-authenticated request. Every bearer is a user; a different machine token for that user reaches the same patches.
_Avoid_: account, principal (on the wire), permission set

**Revocation**:
Permanently ending a machine token's or agent connection's authority, whether by its user, replacement at login, a reused refresh token or the user's deactivation. Its provenance survives, its patches keep their lifecycle state, and reactivation never restores the token. Disconnect everything and deactivation also record when the person's credentials ended, and nothing made or approved at or before then works again, whichever release ended it. A person's own revocation is **Disconnect** wherever they read it, on Your agents and in the CLI; revoke stays the word in code and on the wire.
_Avoid_: ban, token deletion, Revoke in what a person reads

**Bearer parsing**:
The boundary that extracts a machine token or an agent connection's access token from a request's Authorization header. Missing and invalid credentials are indistinguishable to a protected API caller.
_Avoid_: header validation

**Session**:
The browser's sign-in, held by Clerk on Patchy Cloud and by the instance itself on a self-hosted instance, and kept fresh while a person reads a first-party page or company patch. A session can exist before a company is chosen or after deactivation, so signing out remains available even when company access is refused; deactivation ends a self-hosted instance's sessions, and reactivation revives none. Tier 2 viewer callbacks trust the admission JWT until its expiry, then share one backend session check for the rest of the invocation. Database membership, role and deactivation are still checked on every callback.
_Avoid_: token (a machine's credential, not a browser's), cookie (how, not what)

**Browser sign-in**:
A one-use address, good for a minute, that signs whichever browser opens it in as one person and lands on Home: a Clerk sign-in token on Clerk, a ticket at `/dev/browser-sign-in` with dev personas, which a restart forgets. The session offers it where its sign-in can. The demo link takes one per visit, and the desktop client's code exchange hands one to its window. It is a credential, never logged.
_Avoid_: magic link (Clerk's emailed link), hand-off token, session transfer

**Desktop client**:
The one first-party client an instance may name, the desktop app, by its client document's URL in `PATCHY_DESKTOP_CLIENT_ID`. It connects like any client; its consent page also says its own window will be signed in, and its code exchange alone hands that window a browser sign-in. The authorization server metadata names it while the instance offers that.
_Avoid_: trusted client (Patchy trusts no list), first-party app on its own

**Password sign-in**:
A self-hosted instance's sign-in: the email and password of a person's account, checked by the instance, which then holds their session. Accounts come only from [first-run setup](../companies/GLOSSARY.md#language) and invite links, each made in one transaction with the person's user and under the email and password rules sign-in holds. Its page names the instance's company. Wrong passwords are refused for a while once an email or an address has tried too many, and a deactivated person's right password makes no session. A signed-in person changes their own password with their current one, which when wrong counts under the same limits on counts of its own, and that ends their other browser sessions; a [reset link](../companies/GLOSSARY.md#language) sets one without it and ends them all. Only the reset ends CLI logins and agent connections too.
_Avoid_: login (the CLI's), local auth, better-auth (the library, not what a person does)

**Demo link**:
The address `/signin/<secret>` that signs whoever opens it in as one configured account until its end date, taking a browser sign-in per visit. Only the secret's digest is configured; any other secret is an unknown address. It is for reviewers nobody can invite by email, and every open is reported. It exists only where the deployment allows Clerk, so never on a self-hosted instance.
_Avoid_: magic link (Clerk's emailed link), guest access (a patch's guests), backdoor

**Beta link**:
The address `/join/<secret>` that lets one person past the waitlist when nobody knows their email yet, made by the operator for a company's name. The first email entered on it keeps it for good, and Clerk emails that address an ordinary invitation; the person's first create-or-join marks it used and starts their company with its name. It takes an email until its end date, 30 days unless made otherwise. Only the secret's SHA-256 is stored, and one live link holds an address. Revoking withdraws its invitation. Beta links exist only where the deployment allows Clerk, so never on a self-hosted instance.
_Avoid_: invite code, invitation (Clerk's, which a beta link asks for), pass, demo link (one shared account)

**Viewer**:
The signed-in user, their company and role on a first-party page or at a company patch's login door, without a machine credential. A viewer exists only after create-or-join and while the user is active; their email and name follow their current sign-in.
_Avoid_: bearer, machine, principal

**Terms prompt**:
The card that stands in for a viewer's page, at the page's own address, while they haven't accepted the current [terms revisions](../companies/GLOSSARY.md#language): "We've updated our terms", Accept and Sign out. It appears only for a top-level page load in a browser, at the two page boundaries, a first-party page and a company patch's door, and never to a fetch, frame, stream, form post, public patch or client without a browser's fetch metadata. Accept records the revisions it showed, as the account it showed, then goes on to that page. A guest is asked for themselves. Where Patchy doesn't run the instance, its terms don't apply, so a self-hosted instance never shows the prompt.
_Avoid_: terms gate, consent screen (an agent's consent page), terms wall

**Setup link**:
The `?s=` on the Final step panel's setup line: 128 random bits as 26 base32 characters, one live per person for 30 minutes, which `/llms.txt` carries into its login command as `--setup`. Its fetch marks the line picked up; the first device login it starts binds to it, and a second contests it. It keeps how its login ended (pending, denied, expired, contested, connected or confirmed by another account), because device logins are deleted when they finish. It is no credential: it only lets a login show on its owner's own panel. Events carry a separate setup id.
_Avoid_: setup token, setup code (the device login's code is the code), attempt

**Device login**:
The authorization of a machine through a short-lived URL and code that the person confirms, never types, in their signed-in browser. Confirmation records their answer and machine name; only the terminal's poll mints and receives the machine token, once, so an abandoned confirmation creates no credential. Disconnect everything and deactivation cancel a confirmation whose terminal hasn't collected its token.
_Avoid_: device flow (the protocol), OAuth (how agent connections are made), paste your token

**Your agents**:
The user's page of what acts as them, at `/agents` (once `/machines`, which redirects there). Its header says whether agent access is on at their company. Use patches lists their agent connections as apps and Build patches their machine tokens as computers, each with when it was last used, Expires soon in its last week, and its ⋯ Disconnect…, a dialog at its own address naming what stops. One that ended on its own in the last 30 days, unused or expired, stays listed as Access ended with Reconnect. Connect an app at `/agents/connect` is a flow: choose the app (`?app=`), then only its steps, then what it can and can't do once connected. Add a computer at `/agents/computer` gives the setup line and the code to confirm, and answers No agent yet? at `/agents/computer/no-agent` with the words the Final step opens in place (`getAnAgent`). Disconnect everything, a dialog at `/agents/disconnect-all` with today's counts, ends both kinds and cancels approvals not yet collected.
_Avoid_: Your machines (its old name), sessions (a browser's), API keys
