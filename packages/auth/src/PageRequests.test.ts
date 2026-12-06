import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Headers from "effect/http/Headers";
import { Deployment } from "@patchy/core";
import * as PageRequests from "./PageRequests.js";

const principal = { "x-patchy-principal": '{"userId":"usr_ada"}' };

/** Which of these requests the rule decided for `deployment` at `address` lets through. */
const passes = (deployment: Layer.Layer<Deployment.Deployment>, address: string) =>
  Effect.gen(function* () {
    const { fromOwnPage } = yield* PageRequests.PageRequests;
    const asks = (headers: Record<string, string>) => fromOwnPage(Headers.fromInput(headers));
    return {
      sameOrigin: asks({ "sec-fetch-site": "same-origin" }),
      sameOriginWithPrincipal: asks({ "sec-fetch-site": "same-origin", ...principal }),
      principalAlone: asks(principal),
      nothing: asks({}),
      otherSites: ["cross-site", "same-site", "none"].map((site) =>
        asks({ "sec-fetch-site": site, ...principal })
      )
    };
  }).pipe(
    Effect.provide(PageRequests.layer),
    Effect.provide([
      deployment,
      ConfigProvider.layer(ConfigProvider.fromUnknown({ PATCHY_PUBLIC_BASE_URL: address }))
    ])
  );

const sameOriginOnly = {
  sameOrigin: true,
  sameOriginWithPrincipal: true,
  principalAlone: false,
  nothing: false,
  otherSites: [false, false, false]
};

it.effect(
  "takes a principal for the missing header only on self-hosted plain HTTP off loopback",
  () =>
    Effect.gen(function* () {
      const selfHosted = Deployment.layerSelfHosted({ reachesPatchysTeam: false });
      assert.deepStrictEqual(yield* passes(selfHosted, "http://patchy.home.arpa:8080"), {
        ...sameOriginOnly,
        principalAlone: true
      });
      // Where browsers send Fetch Metadata, their word alone counts, header or not.
      for (const address of [
        "https://patchy.home.arpa",
        "http://localhost:3000",
        "http://patchy.localhost:3000",
        "http://127.0.0.1:3000",
        // Any 127.x address is this computer's to a browser.
        "http://127.0.0.2:3000",
        "http://127.255.255.254",
        "http://[::1]:3000"
      ])
        assert.deepStrictEqual(yield* passes(selfHosted, address), sameOriginOnly, address);
      // An address that only starts like one is another computer's.
      for (const address of ["http://127.example:3000", "http://12.7.0.1"])
        assert.isTrue((yield* passes(selfHosted, address)).principalAlone, address);
      // Patchy Cloud and development never take it, whatever their address.
      for (const deployment of [Deployment.layerPatchyCloud, Deployment.layerDevelopment])
        assert.deepStrictEqual(
          yield* passes(deployment, "http://patchy.home.arpa:8080"),
          sameOriginOnly
        );
    })
);

it.effect("takes only same-origin where nothing decided otherwise", () =>
  Effect.gen(function* () {
    const { fromOwnPage } = yield* PageRequests.PageRequests;
    assert.isTrue(fromOwnPage(Headers.fromInput({ "sec-fetch-site": "same-origin" })));
    assert.isFalse(fromOwnPage(Headers.fromInput(principal)));
  })
);
