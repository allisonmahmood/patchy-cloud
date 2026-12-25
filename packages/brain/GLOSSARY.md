# Company Brain

What a company knows, kept by its people's agents: notes one agent saves for the person it acts for and the colleagues who need them, and any of their agents finds. Agents look after all of it; people tell their agents things and ask them. The company's switch and its teams are [Companies](../companies/GLOSSARY.md)', and the tools agents use are [Patchy MCP](../mcp/GLOSSARY.md)'s. Its product decisions live in [the product](../../docs/product.md#company-brain).

## Language

**Company Brain**:
A company's notes and the search over them, off until an admin turns it on. The agent's tools call it company knowledge, the words a person would use.
_Avoid_: knowledge base, wiki, memory (an agent's own)

**Note**:
One thing worth knowing, in plain words: a title with the words a colleague would look for, and up to 4,000 characters of text. It has one audience and a version that each change advances. Several things are several notes.
_Avoid_: page, document, memory, entry

**Note audience**:
Who can read a note, always exactly one of the company, a team, or its creator alone. Team membership is read on every call, and an admin reads no more than anyone else. A note someone can't read answers as one that isn't there.
_Avoid_: space, scope, visibility, permission

**Personal note**:
A note only its creator can read, such as a preference. A search brings the person's newest ones along, so their agent follows them without asking for them.
_Avoid_: private note, draft

**Creator**:
The person whose agent first saved a note. It never changes, whoever changes the note. Only they can make a shared note personal again.
_Avoid_: owner (a note has none), author

**Change**:
Anything done to a note after it was saved: new words, a new audience, removing it or bringing it back. Whoever can read a note can change it, to an audience they are in themselves. A change names the version it saw and the exact words it replaces, so everything it doesn't name stays.
_Avoid_: edit (for the whole act), update, revision

**Past**:
What each change replaced, with who did it and when, kept for 30 days and then deleted. It is shown to whoever made a change and to the note's creator, only ever in words they could see at the time or can now.
_Avoid_: history, audit log, trash

**Remove**:
Taking a note away from everyone who could read it. For 30 days its creator or whoever removed it can bring it back as it was, wherever its audience has moved since, and nobody else hears of it; after that it is gone.
_Avoid_: delete (what happens after the 30 days), archive, retire

**Figure**:
Something in a note that tells where it came from: a currency amount, a percentage, a large number, a code such as REQ-2026-07 or a note's id. A date, a year, a small number, a name and a figure in words are not. The same amount in another currency is another figure.
_Avoid_: secret (a credential, which no note holds), sensitive data

**Guard**:
The refusal of a save for more than one person that carries a figure only narrower notes hold, of those the person can read. It names the figure and the note, so their agent leaves it out or saves for fewer people. It asks nothing about the note being shared itself, or what the person said in the last hour. It can't see restricted content in someone's own words.
_Avoid_: DLP, filter, approval
