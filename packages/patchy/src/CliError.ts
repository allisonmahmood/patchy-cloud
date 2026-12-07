/**
 * Every failure the CLI reports, and the one table that turns it into an exit
 * code. Each tag carries a `kind` naming who has to act — the caller (`local`),
 * the instance's policy (`rejected`), or the network and the operator
 * (`unreachable`) — and `exitCode` maps a kind to 1, 2 or 3. Nothing else
 * exits the process with a code of its own: interruption is 130 by Effect's
 * runtime, and a defect is 1. Decided as the CLI contract for agents
 * (docs/adr/ADR-0004).
 */
import * as Schema from "effect/Schema";
import type * as HttpClientError from "effect/http/HttpClientError";
import {
  AdminRequired,
  Behind,
  GuestsUnavailable,
  guestReasonText,
  HasDependants,
  NoRepo,
  NotOwner,
  PatchDeleted,
  PatchRetired,
  PatchState,
  PersonalBrainExists,
  SourcesOff,
  ToolRefusal,
  WrongState
} from "@patchy/api";

export type Kind = "local" | "rejected" | "unreachable";

/** The exit-code ladder, keyed by kind. */
export const exitCode = (kind: Kind): 1 | 2 | 3 =>
  kind === "local" ? 1 : kind === "rejected" ? 2 : 3;

const fields = {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect())
};

/** Fixable without touching the network: arguments, files, local state, the HTML. */
export class LocalError extends Schema.TaggedError<LocalError>()("LocalError", {
  ...fields,
  // The installed CLI's own `Unexpected error`, relayed: exit 1 there and here, and like a defect
  // of this CLI's it offers `patchy feedback`.
  unexpected: Schema.optionalKey(Schema.Literal(true))
}) {
  readonly kind = "local";
}

/** Structured details at the CLI output boundary, including installed CLI failures. */
export const refusalFields = {
  patchId: Schema.optionalKey(PersonalBrainExists.fields.patchId),
  owner: Schema.optionalKey(NotOwner.fields.owner),
  dependants: Schema.optionalKey(HasDependants.fields.dependants),
  hiddenCount: Schema.optionalKey(Schema.Number),
  sources: Schema.optionalKey(SourcesOff.fields.sources),
  state: Schema.optionalKey(PatchState),
  purgeAt: Schema.optionalKey(PatchDeleted.fields.purgeAt),
  // `no_repo`: the version that has nothing to pull; `owner` names who can publish it again.
  versionNumber: Schema.optionalKey(NoRepo.fields.versionNumber),
  // `behind`: the copy's version, the newer one, and who published it when.
  baseVersion: Schema.optionalKey(Behind.fields.baseVersion),
  latestVersion: Schema.optionalKey(Behind.fields.latestVersion),
  publishedBy: Schema.optionalKey(Behind.fields.publishedBy),
  publishedAt: Schema.optionalKey(Behind.fields.publishedAt),
  admins: Schema.optionalKey(AdminRequired.fields.admins),
  reason: Schema.optionalKey(GuestsUnavailable.fields.reason),
  // A refusal Patchy MCP's door would give, from `patchy dev agent`.
  from: Schema.optionalKey(ToolRefusal.fields.from),
  details: ToolRefusal.fields.details,
  retryAfterSeconds: ToolRefusal.fields.retryAfterSeconds
};

const refusal = Schema.Union([
  // The door's refusal: who refused, its code, and any details and retry delay. First, because a
  // patch's own code may be any string, `patch_retired` included; no instance refusal has `from`.
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.String,
    code: ToolRefusal.fields.code,
    from: ToolRefusal.fields.from,
    details: ToolRefusal.fields.details,
    retryAfterSeconds: ToolRefusal.fields.retryAfterSeconds
  }),
  AdminRequired,
  GuestsUnavailable,
  NotOwner,
  NoRepo,
  Behind,
  PatchRetired,
  PatchDeleted,
  HasDependants,
  SourcesOff,
  WrongState,
  PersonalBrainExists,
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.String,
    code: Schema.optionalKey(Schema.String)
  })
]);

// This adapter relays the wire's code, not a service's own failure model.
// Separate CLI tags would duplicate @patchy/api's refusal union.
const refusalMessage = (value: typeof refusal.Type): string => {
  switch (value.code) {
    case "not_owner":
      if ("owner" in value)
        return `This patch belongs to ${value.owner.name}. Ask them, or an admin, to reassign it.`;
      break;
    case "patch_retired":
      return "This patch is retired. Restore it (patchy restore) or ask an admin.";
    case "patch_deleted":
      if ("purgeAt" in value)
        return `This patch is deleted. Reclaim date: ${value.purgeAt}. Restore it before that date (patchy restore) or ask an admin.`;
      break;
    case "has_dependants":
      if ("dependants" in value)
        return `Other live patches read these resources.\n${value.dependants.map((patch) => `- ${patch.patchId} ${patch.name} (${patch.owner.name})`).join("\n")}${"hiddenCount" in value && value.hiddenCount ? `\n- ${value.hiddenCount} others` : ""}\nAsk the person you are working for before forcing.`;
      break;
    case "sources_off":
      if ("sources" in value)
        return `This patch reads sources that are off.\n${value.sources.map((source) => `- ${source.patchId}${source.name === undefined ? "" : ` ${source.name}`} / ${"store" in source ? source.store : source.table}: ${source.state}`).join("\n")}\nAsk the person you are working for before forcing.`;
      break;
    case "wrong_state":
      if ("state" in value)
        return `This patch is ${value.state}; this action is not available in that state.`;
      break;
    case "guests_unavailable":
      if ("reason" in value)
        return `Guests can't open this patch. ${guestReasonText(value.reason)}`;
  }
  return value.error;
};

/** A decoded wire refusal, with an optional command-specific repair message. */
export class RejectedError extends Schema.TaggedError<RejectedError>()("RejectedError", {
  refusal,
  hint: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect())
}) {
  readonly kind = "rejected";
  override get message() {
    return this.hint ?? refusalMessage(this.refusal);
  }
}

// Share the relay's ADR-0004 field allowlist; wire additions must not widen CLI output.
const encodeRefusalDetails = Schema.encodeSync(
  Schema.Struct({ code: Schema.optionalKey(Schema.String), ...refusalFields })
);
export const refusalDetails = (error: RejectedError) => encodeRefusalDetails(error.refusal);

/**
 * Why no usable answer came: none arrived whole (`transport`: DNS, connect, a timeout, a body cut
 * off), the answer was a status or state nothing describes (`response`), or its body could not be
 * read (`decode`).
 * The output contract offers `patchy feedback` after the last two, never after `transport`.
 */
export const UnreachableReason = Schema.Literals(["transport", "response", "decode"]);
export type UnreachableReason = typeof UnreachableReason.Type;

/**
 * Whether a response's body stopped arriving. Effect reports it as a `DecodeError` or
 * `EmptyBodyError` caused by the connection's error; parsing a body that arrived fails with a
 * `SyntaxError`, or as a `SchemaError`.
 */
export const bodyCutOff = (error: HttpClientError.HttpClientError | Schema.SchemaError): boolean =>
  error._tag === "HttpClientError" &&
  (error.reason._tag === "DecodeError" || error.reason._tag === "EmptyBodyError") &&
  error.reason.cause !== undefined &&
  !(error.reason.cause instanceof SyntaxError);

/**
 * Why a request failed in the HTTP client, or its body failed the schema it was read with. Effect
 * reports two things as a `DecodeError` that this tells apart: a body that stopped arriving, which
 * is `transport`, and the generated client's answer to a status the API doesn't declare, such as
 * a 500, which is `response`. Only a body that arrived and could not be read is `decode`.
 */
export const unreachableReason = (
  error: HttpClientError.HttpClientError | Schema.SchemaError
): UnreachableReason => {
  if (error._tag === "SchemaError") return "decode";
  const reason = error.reason;
  switch (reason._tag) {
    // Nothing answered: the connection failed, or a request that could not be built was never sent.
    case "TransportError":
    case "EncodeError":
    case "InvalidUrlError":
      return "transport";
    case "StatusCodeError":
      return "response";
    case "DecodeError":
    case "EmptyBodyError": {
      if (bodyCutOff(error)) return "transport";
      const { status } = reason.response;
      return status >= 200 && status < 300 ? "decode" : "response";
    }
  }
};

/** No usable answer from the instance: connect, timeout, 5xx, an unparseable body. */
export class UnreachableError extends Schema.TaggedError<UnreachableError>()("UnreachableError", {
  ...fields,
  instanceUrl: Schema.String,
  reason: UnreachableReason
}) {
  readonly kind = "unreachable";
}

/**
 * Exact-current tooling is required before starting a new publish or dev session.
 * Inside a patch repo the repair is `pnpm patchy refresh`. Outside one, only the
 * global CLI is involved, so `installer` carries the instance's install line,
 * which upgrades it; refresh reconciles a repo and cannot.
 */
export class ReleaseMismatch extends Schema.TaggedError<ReleaseMismatch>()("ReleaseMismatch", {
  component: Schema.Literals(["pin", "cli", "runtime"]),
  loaded: Schema.String,
  current: Schema.String,
  installer: Schema.optionalKey(Schema.String)
}) {
  readonly kind = "local";
  readonly code = "release_mismatch";
  override get message() {
    const label =
      this.component === "cli" ? "CLI" : this.component === "pin" ? "Pinned" : "Runtime";
    const mismatch = `${label} release ${this.loaded} does not match instance release ${this.current}.`;
    return this.installer === undefined
      ? `${mismatch} Run: pnpm patchy refresh`
      : `${mismatch} Upgrade the global CLI by rerunning the instance's installer:\n${this.installer}`;
  }
}

/** Display the target without credentials, query parameters or fragments. */
const instanceLabel = (value: string): string => {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "<invalid instance URL>";
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "<invalid instance URL>";
  }
};

/** A repo's stored instance cannot be overridden or replaced by a publish result. */
export class InstanceMismatch extends Schema.TaggedError<InstanceMismatch>()("InstanceMismatch", {
  stored: Schema.String,
  requested: Schema.String
}) {
  readonly kind = "local";
  readonly code = "instance_mismatch";
  static new(props: { readonly stored: string; readonly requested: string }) {
    return new InstanceMismatch({
      stored: instanceLabel(props.stored),
      requested: instanceLabel(props.requested)
    });
  }
  override get message() {
    return `patchy.json is bound to ${this.stored}, but this command targets ${this.requested}. Use the same instance; publishing does not change the repo's instance.`;
  }
}

export const CliError = Schema.Union([
  LocalError,
  RejectedError,
  UnreachableError,
  ReleaseMismatch,
  InstanceMismatch
]);
export type CliError = typeof CliError.Type;
export const isCliError = Schema.is(CliError);
