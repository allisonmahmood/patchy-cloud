import { runtimeByteLimits } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import type { SdkCapability } from "../Capability.js";

export const capability = {
  id: "integrations.imap",
  group: "Integrations",
  name: "Company mailbox over IMAP, and sending from it",
  entrypoints: ["patchy/_generated/server.ts: ctx.connections"],
  runs: "Tier 2 actions. patchy dev reads the real mailbox through the instance as the machine key's person, and simulates sends",
  limits: `Declare a connected IMAP mailbox: folders are opened with EXAMINE and fetched with BODY.PEEK, so no read changes the mailbox or marks mail read. Where an admin enables sending, send and reply go out over SMTP as the connection's one address: plain text up to ${registry["imap.send.text"].default.toLocaleString("en-US")} characters, ${registry["imap.send.recipients"].default} recipients, ${registry["imap.sends.daily"].default} emails a day per connection, each idempotencyKey sent at most once; no attachments or HTML. listFolders, folderStatus, scanMessages (oldest first from since or past a stored checkpoint, resumable), listMessages (newest first), searchMessages (newest first, a window at a time, so a page can be empty and not done) and getMessages (up to 25 refs, each message's cleaned text up to 256 KiB and its parts); stageAttachment stages one part, up to 20 MiB, as an Upload the action adopts with ctx.files.<store>.put, within the viewer's 16 staged uploads and 100 MiB. Pages hold 100 summaries; a ref from before a folder's UIDVALIDITY changed fails mailbox_reset; a refused password pauses the connection and calls fail auth_failed. ${runtimeByteLimits.imapBytes / 1024} KiB of arguments, ${runtimeByteLimits.resultBytes / 1024 ** 2} MiB results and a 15-second service deadline bounded by the action's remaining time; two reads run at once per mailbox. Queries and mutations cannot use ctx.connections; IMAP reads are not live-query dependencies.`
} satisfies SdkCapability;
