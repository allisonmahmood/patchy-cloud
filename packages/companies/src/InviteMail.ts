import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Cryptography } from "@patchy/core";

export class InviteMailError extends Schema.TaggedError<InviteMailError>()("InviteMailError", {
  operation: Schema.Literals(["create", "revoke"]),
  invitationId: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message() {
    return `Clerk invitation ${this.operation} failed.`;
  }
}

/** Clerk has nothing left to revoke: the emailed invitation was revoked, or accepted at sign-up. */
export class InvitationNotPending extends Schema.TaggedError<InvitationNotPending>()(
  "InvitationNotPending",
  {
    invitationId: Schema.String,
    state: Schema.Literals(["accepted", "revoked"]),
    cause: Schema.optional(Schema.Defect())
  }
) {
  override get message() {
    return `The emailed invitation is already ${this.state}.`;
  }
}

const notPendingStates = new Map<string, InvitationNotPending["state"]>([
  ["invitation_already_revoked", "revoked"],
  ["invitation_already_accepted", "accepted"]
]);

export class InviteMail extends Context.Service<
  InviteMail,
  {
    readonly create: (email: string) => Effect.Effect<string, InviteMailError>;
    readonly revoke: (id: string) => Effect.Effect<void, InviteMailError | InvitationNotPending>;
  }
>()("@patchy/companies/InviteMail") {}

export const make = Effect.gen(function* () {
  const secretKey = yield* Config.schema(
    Schema.Redacted(Schema.NonEmptyString),
    "CLERK_SECRET_KEY"
  );
  // Clerk's SDK loads only where Clerk sends invitations: a self-hosted instance never evaluates it.
  const [{ createClerkClient }, { isClerkAPIResponseError }] = yield* Effect.promise(() =>
    Promise.all([import("@clerk/backend"), import("@clerk/backend/errors")])
  );
  const client = createClerkClient({
    secretKey: Redacted.value(secretKey),
    telemetry: { disabled: true }
  });
  // No redirect URL: the emailed link then opens Clerk's own sign-up or sign-in page, which
  // consumes the invitation ticket, the only way past waitlist mode. Clerk then sends the
  // person to the instance's home URL, and the app takes a person without a company to /join.
  const create = Effect.fn("InviteMail.create")(function* (email: string) {
    const invitation = yield* Effect.tryPromise({
      try: () =>
        client.invitations.createInvitation({
          emailAddress: email,
          ignoreExisting: true,
          notify: true
        }),
      catch: (cause) => new InviteMailError({ operation: "create", cause })
    });
    return invitation.id;
  });
  const revoke = Effect.fn("InviteMail.revoke")((id: string) =>
    Effect.tryPromise({
      try: () => client.invitations.revokeInvitation(id),
      catch: (cause) => {
        const states =
          isClerkAPIResponseError(cause) && cause.status === 400
            ? cause.errors.map((error) => notPendingStates.get(error.code))
            : [];
        const [state] = states;
        return state !== undefined && states.every((each) => each === state)
          ? new InvitationNotPending({ invitationId: id, state, cause })
          : new InviteMailError({ operation: "revoke", invitationId: id, cause });
      }
    }).pipe(Effect.asVoid)
  );
  return InviteMail.of({ create, revoke });
});

export const layer = Layer.effect(InviteMail, make);

export type Event =
  | { readonly operation: "create"; readonly email: string; readonly id: string }
  | { readonly operation: "revoke"; readonly id: string };

export class Recording extends Context.Service<
  Recording,
  { readonly events: Effect.Effect<ReadonlyArray<Event>> }
>()("@patchy/companies/InviteMail/Recording") {}

export const layerRecording = Layer.effectContext(
  Effect.gen(function* () {
    const cryptography = yield* Cryptography.Cryptography;
    const events = yield* Ref.make<ReadonlyArray<Event>>([]);
    const create = Effect.fn("InviteMail.recordCreate")(function* (email: string) {
      const id = yield* cryptography.internalId("clerk_inv");
      yield* Ref.update(events, (current): ReadonlyArray<Event> => [
        ...current,
        { operation: "create", email, id }
      ]);
      return id;
    });
    const revoke = Effect.fn("InviteMail.recordRevoke")((id: string) =>
      Ref.update(events, (current): ReadonlyArray<Event> => [
        ...current,
        { operation: "revoke", id }
      ])
    );
    return Context.make(InviteMail, InviteMail.of({ create, revoke })).pipe(
      Context.add(Recording, Recording.of({ events: Ref.get(events) }))
    );
  })
);

export const layerFailing = Layer.succeed(
  InviteMail,
  InviteMail.of({
    create: () => Effect.fail(new InviteMailError({ operation: "create" })),
    revoke: (id) => Effect.fail(new InviteMailError({ operation: "revoke", invitationId: id }))
  })
);
