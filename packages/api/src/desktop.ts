import * as Schema from "effect/Schema";

const environmentId = Schema.String.check(Schema.isPattern(/^[\w.:-]{1,128}$/));
const assistantId = Schema.String.check(Schema.isUUID());
const Name = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value) => value.trim() !== "" && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
);

// Match the original spelling too. URL parsing alone would erase credentials, dot
// segments, backslashes or an empty query before we could refuse them.
const Origin = Schema.String.check(
  Schema.isMaxLength(267),
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.protocol === "https:" &&
      value === url.origin &&
      url.hostname.length <= 253 &&
      url.port !== "0" &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(url.hostname)
    );
  })
);

const Host = Schema.Struct({
  environmentId,
  label: Name,
  url: Schema.NullOr(Origin),
  assistants: Schema.Array(
    Schema.Struct({ id: assistantId, name: Name.check(Schema.isMaxLength(60)) })
  ).check(
    Schema.isMaxLength(64),
    Schema.makeFilter((list) => new Set(list.map(({ id }) => id)).size === list.length)
  )
});

const primary = Schema.NullOr(Schema.Struct({ environmentId, assistantId }));
const proofKeyThumbprint = Schema.String.check(Schema.isPattern(/^(?:[\w-]{43}|[a-fA-F0-9]{64})$/));
const proof = Schema.String.check(Schema.isPattern(/^pdp_[\w-]{43}$/));

export const DesktopDirectoryRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read") }),
  Schema.Struct({ action: Schema.Literal("publish"), host: Host }),
  Schema.Struct({ action: Schema.Literal("remove"), environmentId }),
  Schema.Struct({ action: Schema.Literal("primary"), primary, expected: primary }),
  Schema.Struct({ action: Schema.Literal("proof"), environmentId, proofKeyThumbprint }),
  Schema.Struct({ action: Schema.Literal("verify"), environmentId, proofKeyThumbprint, proof })
]);

export const DesktopDirectory = Schema.Struct({
  userId: Schema.String,
  companyId: Schema.String,
  hosts: Schema.Array(Host).check(Schema.isMaxLength(64)),
  primary
});

export const DesktopDirectoryResponse = Schema.Union([
  DesktopDirectory,
  Schema.Struct({ proof }),
  Schema.Struct({ verified: Schema.Literal(true) })
]);
