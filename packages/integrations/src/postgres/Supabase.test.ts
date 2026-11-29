// @effect-diagnostics nodeBuiltinImport:off -- the pin reads each root as Node's X.509 parser does.
import { X509Certificate } from "node:crypto";
import { assert, it } from "vitest";
import {
  isSupabaseDirectHost,
  isSupabaseHost,
  isSupabasePooler,
  SUPABASE_ROOTS,
  supabasePoolerProject
} from "./Supabase.js";

it("pins Supabase's two production roots by fingerprint, so a swapped certificate fails here", () => {
  assert.deepStrictEqual(
    SUPABASE_ROOTS.map((pem) => {
      const root = new X509Certificate(pem);
      return {
        subject: root.subject,
        ca: root.ca,
        validTo: root.validTo,
        sha256: root.fingerprint256
      };
    }),
    [
      {
        subject: "C=US\nST=Delware\nL=New Castle\nO=Supabase Inc\nCN=Supabase Root 2021 CA",
        ca: true,
        validTo: "Apr 26 10:56:53 2031 GMT",
        sha256:
          "80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA"
      },
      {
        subject: "C=US\nST=Delware\nL=New Castle\nO=Supabase Inc\nCN=Supabase Root 2021 CA",
        ca: true,
        validTo: "Sep  1 08:01:25 2035 GMT",
        sha256:
          "5F:9B:77:95:1A:7A:A1:30:3F:9B:58:EE:A9:BF:A8:9E:35:8C:FD:C1:5F:97:86:FF:10:D4:93:0A:72:2C:9A:E2"
      }
    ]
  );
});

it("knows Supabase's hosts on label boundaries, in any case", () => {
  for (const host of [
    "aws-0-us-east-1.pooler.supabase.com",
    "db.abcdefghijklmnopqrst.supabase.co",
    "DB.ABCDEFGHIJKLMNOPQRST.SUPABASE.CO",
    "abcdefghijklmnopqrst.supabase.co."
  ])
    assert.isTrue(isSupabaseHost(host), host);
  for (const host of [
    "supabase.co",
    "notsupabase.co",
    "db.notsupabase.com",
    "supabase.co.example.com",
    "db.abc.supabase.cop",
    "203.0.113.7"
  ])
    assert.isFalse(isSupabaseHost(host), host);
  assert.isTrue(isSupabaseDirectHost("db.abcdefghijklmnopqrst.supabase.co"));
  assert.isFalse(isSupabaseDirectHost("aws-0-us-east-1.pooler.supabase.com"));
  assert.isFalse(isSupabaseDirectHost("db.a.b.supabase.co"));
  assert.isTrue(isSupabasePooler("AWS-1-us-east-1.Pooler.Supabase.com"));
  assert.isFalse(isSupabasePooler("db.abcdefghijklmnopqrst.supabase.co"));
});

it("reads the project from a pooler username's last dot, and nothing off the pooler", () => {
  const pooler = "aws-0-us-east-1.pooler.supabase.com";
  assert.strictEqual(
    supabasePoolerProject({ host: pooler, role: "patchy.AbcdefghijklmnopqRST" }),
    "abcdefghijklmnopqrst"
  );
  assert.strictEqual(
    supabasePoolerProject({ host: pooler, role: "team.reader.abcdefghijklmnopqrst" }),
    "abcdefghijklmnopqrst"
  );
  assert.strictEqual(supabasePoolerProject({ host: pooler, role: "patchy" }), "");
  assert.isUndefined(
    supabasePoolerProject({ host: "db.abcdefghijklmnopqrst.supabase.co", role: "patchy.other" })
  );
});
