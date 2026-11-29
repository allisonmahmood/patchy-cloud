/**
 * Requests that name what a caller decodes in a form no client's own encoding would send, for the
 * routes that answered before callers named any: each must read them as naming nothing.
 */
import { Authorization } from "@patchy/api";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";

/** `integrations` values that aren't one valid list: garbage, a repeated key, past 200 characters. */
export const malformed: ReadonlyArray<ReadonlyArray<string>> = [
  ["Not a list!"],
  ["postgres,models", "models"],
  [`models,${"x,".repeat(100)}postgres`]
];

/** A client's bearer `token`, with `integrations` set raw on every request, once per value. */
export const rawIntegrations = (token: string, integrations: ReadonlyArray<string>) =>
  HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
    next(
      integrations.reduce(
        (sent, value) => HttpClientRequest.appendUrlParam(sent, "integrations", value),
        HttpClientRequest.bearerToken(request, token)
      )
    )
  );
