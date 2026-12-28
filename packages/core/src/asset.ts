// @effect-diagnostics nodeBuiltinImport:off -- names each file's bytes once on load, before any page draws.
// oxlint-disable-next-line no-restricted-imports -- as above: cache keys, computed outside Effect.
import { createHash } from "node:crypto";

/** A script or stylesheet of ours that pages load by URL. */
export interface Asset {
  readonly path: `/${string}`;
  readonly text: string;
  /** The SHA-256 of its bytes, in hex. */
  readonly digest: string;
  /** The URL that names its bytes, which a browser keeps for good. */
  readonly src: string;
}
/** Taken as the release loads, not as it is built: what a file says can depend on what is beside it. */
export const asset = (path: Asset["path"], text: string): Asset => {
  const digest = createHash("sha256").update(text).digest("hex");
  return { path, text, digest, src: `${path}?v=${digest}` };
};
