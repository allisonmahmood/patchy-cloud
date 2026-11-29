import { assert, it } from "@effect/vitest";
import { type NotionListInput, type NotionSnapshot } from "@patchy/api";
import { registry } from "@patchy/limits/registry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as UrlParams from "effect/http/UrlParams";
import { planGet, planList, planMarkdown, planPeople, planSearch } from "./Reads.js";
import { Refusal } from "./Source.js";

const id = (suffix: number) => `00000000-0000-4000-8000-${suffix.toString(16).padStart(12, "0")}`;
const sourceId = id(1);
const otherId = id(2);
const userId = id(3);
const rowId = id(4);
const time = "2026-01-01T00:00:00.000Z";
const fields = [
  { id: "title", name: "Name", type: "title" },
  { id: "stat", name: "Status", type: "status" },
  { id: "who", name: "Assignee", type: "people" },
  { id: "flag", name: "Done", type: "checkbox" }
];
const snapshot = (
  properties: NotionSnapshot["dataSources"][number]["properties"] = fields
): NotionSnapshot => ({
  workspace: { id: "workspace", name: "Probe" },
  botId: "bot",
  access: "read",
  dataSources: [
    {
      id: sourceId,
      key: "Tasks",
      title: "Tasks",
      databaseTitle: "Tasks",
      url: "https://notion.so/tasks",
      properties
    }
  ],
  exclusions: []
});
const property = (id: string, type: string, value: unknown) => ({ id, type, [type]: value });
const row = (properties: Record<string, unknown>) => ({
  object: "page",
  id: rowId,
  url: "https://notion.so/task",
  created_time: time,
  last_edited_time: time,
  in_trash: false,
  parent: { type: "data_source_id", data_source_id: sourceId },
  properties,
  trace: "drop this"
});
const rowFields = {
  Name: property("title", "title", [{ plain_text: "Task" }]),
  Status: property("stat", "status", { name: "To do", color: "orange" }),
  Assignee: property("who", "people", []),
  Done: property("flag", "checkbox", false)
};
const task = row(rowFields);
const page = (results: readonly unknown[], next: string | null = null) => ({
  results,
  next_cursor: next,
  has_more: next !== null
});
/** `send` with bytes to spare. */
const spare = (
  send: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<unknown, Refusal>
) => Object.assign(send, { budget: { remaining: Infinity } });
/** A sender that answers with `reply` and keeps every request it was handed. */
const notion = (reply: (request: HttpClientRequest.HttpClientRequest) => unknown) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const send = spare((request) =>
    Effect.sync(() => {
      requests.push(request);
      return reply(request);
    })
  );
  return { send, requests };
};
const body = (request: HttpClientRequest.HttpClientRequest) => {
  if (request.body._tag !== "Uint8Array") throw new Error("Expected a JSON request");
  return JSON.parse(new TextDecoder().decode(request.body.body));
};
const list = (input: Omit<NotionListInput, "source">, saved = snapshot()) =>
  planList(saved, { source: "Tasks", ...input });
const notFound = spare(() => Effect.fail(new Refusal({ code: "not_found" })));
/** The call's deadline, as a list runs it: the test clock starts at 0. */
const deadline = registry["integration.deadline"].default;

it.effect("queries by property id, sends nothing else, and reads a renamed property", () =>
  Effect.gen(function* () {
    const sent = notion(() =>
      page([row({ Renamed: rowFields.Name, Status: rowFields.Status })], "upstream")
    );
    const read = yield* list({
      eq: { Status: "To do" },
      contains: { Assignee: userId },
      orderBy: { property: "createdTime", direction: "desc" },
      select: ["Name", "Status"],
      limit: 1
    });
    const first = yield* read(sent.send, deadline);
    assert.lengthOf(sent.requests, 1);
    const query = sent.requests[0]!;
    assert.equal(query.url, `/data_sources/${sourceId}/query`);
    assert.deepEqual(body(query), {
      result_type: "page",
      page_size: 1,
      filter: {
        and: [
          { property: "stat", status: { equals: "To do" } },
          { property: "who", people: { contains: userId } }
        ]
      },
      sorts: [{ timestamp: "created_time", direction: "descending" }]
    });
    assert.deepEqual(UrlParams.getAll(query.urlParams, "filter_properties"), ["title", "stat"]);
    assert.deepEqual({ ...first.rows[0]!.properties }, { Name: "Task", Status: "To do" });
    assert.notProperty(first.rows[0]!, "trace");
    assert.equal(first.cursor, "upstream");
  })
);

it.effect("hands Notion's cursor back as its start cursor", () =>
  Effect.gen(function* () {
    const sent = notion(() => page([task]));
    const next = yield* (yield* list({ cursor: "upstream" }))(sent.send, deadline);
    assert.equal(body(sent.requests[0]!).start_cursor, "upstream");
    assert.isNull(next.cursor);
  })
);

it.effect("refuses arguments the snapshot doesn't take, with nothing to send", () =>
  Effect.gen(function* () {
    const refused: ReadonlyArray<Omit<NotionListInput, "source">> = [
      { eq: { Done: null } },
      { eq: { Missing: "x" } },
      { contains: { Assignee: "not an id" } },
      { range: { property: "createdTime", gt: "yesterday" } },
      { range: { property: "createdTime" } },
      { select: ["Unknown"] }
    ];
    for (const input of refused)
      assert.equal(
        (yield* list(input).pipe(Effect.flip)).code,
        "invalid_request",
        JSON.stringify(input)
      );
    const unknown = planList(snapshot(), { source: "Elsewhere" });
    assert.equal((yield* unknown.pipe(Effect.flip)).code, "invalid_request");
  })
);

it.effect("names a selected property Notion deleted or retyped", () =>
  Effect.gen(function* () {
    const read = yield* list({});
    const withoutName = {
      Status: rowFields.Status,
      Assignee: rowFields.Assignee,
      Done: rowFields.Done
    };
    for (const changed of [
      withoutName,
      { ...rowFields, Name: property("title", "rich_text", []) }
    ]) {
      const failure = yield* read(notion(() => page([row(changed)])).send, deadline).pipe(
        Effect.flip
      );
      assert.include(failure, { code: "shape_mismatch", property: "Name" });
    }
  })
);

it.effect("names the data source when Notion no longer finds it", () =>
  Effect.gen(function* () {
    const failure = yield* (yield* list({}))(notFound, deadline).pipe(Effect.flip);
    assert.include(failure, { code: "not_found", dataSource: "Tasks" });
  })
);

it.effect("refuses a page past Notion's 10,000-row stop", () =>
  Effect.gen(function* () {
    const sent = notion(() => ({
      ...page([task], "next"),
      request_status: { type: "incomplete" }
    }));
    const failure = yield* (yield* list({}))(sent.send, deadline).pipe(Effect.flip);
    assert.equal(failure.code, "offset_exhausted");
  })
);

it.effect("reads people, mentions and relations at Notion's cut whole, page after page", () =>
  Effect.gen(function* () {
    const relation = { id: "p%3Fid", name: "Project", type: "relation", relationTarget: otherId };
    const mention = { plain_text: "Page", mention: { type: "page", page: { id: rowId } } };
    const mentions = Array.from({ length: 26 }, () => mention);
    const people = Array.from({ length: 26 }, (_, i) => ({ id: id(i + 10), name: "Assignee" }));
    const sent = notion(({ method, url, urlParams }) => {
      if (url.endsWith("/properties/title"))
        return page(mentions.map((title) => ({ type: "title", title })));
      if (url.endsWith("/properties/who"))
        return page(people.map((person) => ({ type: "people", people: person })));
      if (url.endsWith(`/properties/${relation.id}`)) {
        const next = UrlParams.getAll(urlParams, "start_cursor")[0];
        return page(
          [{ type: "relation", relation: { id: next ? otherId : rowId } }],
          next ? null : "second"
        );
      }
      assert.equal(method, "POST");
      return page([
        row({
          Name: property("title", "title", mentions.slice(0, 25)),
          Assignee: property("who", "people", people.slice(0, 25)),
          Project: { ...property(relation.id, "relation", []), has_more: true }
        })
      ]);
    });
    const read = yield* list(
      { select: ["Name", "Assignee", "Project"] },
      snapshot([...fields, relation])
    );
    const { rows } = yield* read(sent.send, deadline);
    assert.deepEqual(
      { ...rows[0]!.properties },
      { Name: "Page".repeat(26), Assignee: people, Project: [rowId, otherId] }
    );
  })
);

it.effect("lists a page with nothing cut in one request, however long Notion took", () =>
  Effect.gen(function* () {
    const sent = notion((request) =>
      page(
        Array.from({ length: body(request).page_size }, (_, i) => ({ ...task, id: id(100 + i) })),
        "next"
      )
    );
    // Past the time a completion may start: rows with nothing cut need none.
    const slow = spare((request) =>
      Effect.sleep("14 seconds").pipe(Effect.andThen(sent.send(request)))
    );
    const listed = yield* Effect.forkChild((yield* list({}))(slow, deadline));
    yield* TestClock.adjust(deadline);
    const { rows, cursor } = yield* Fiber.join(listed);
    assert.lengthOf(sent.requests, 1);
    assert.equal(body(sent.requests[0]!).page_size, 100);
    assert.lengthOf(rows, 100);
    assert.equal(cursor, "next");
  })
);

const relation = { id: "proj", name: "Project", type: "relation", relationTarget: otherId };
/** A query's answer: `size` rows from `offset`, each with its relation cut. */
const cutRows = (size: number, offset = 0) =>
  page(
    Array.from({ length: size }, (_, i) => ({
      ...row({ ...rowFields, Project: { ...property("proj", "relation", []), has_more: true } }),
      id: id(100 + offset + i)
    })),
    `after ${size}`
  );
/** One page of a cut relation's 100 references. */
const references = (next: string | null) =>
  page(
    Array.from({ length: 100 }, () => ({ type: "relation", relation: { id: otherId } })),
    next
  );
const answerBytes = (answer: unknown) => JSON.stringify(answer).length;
/**
 * A Notion that cuts every row's relation, which row `i` holds 100 references of per page for
 * `pages(i)` pages, and takes `latency` milliseconds for each answer: 250 unless it says
 * otherwise, by the request and how many queries came before. A query's cursor names how many rows
 * it answered; `shift` moves the rows a query answers, as edits in between would. Answers are drawn
 * from `bytes`, refused `too_large` past it, as the call's budget does.
 */
const slowNotion = (
  pages: (row: number) => number,
  options: {
    readonly shift?: (query: number) => number;
    readonly latency?: (request: HttpClientRequest.HttpClientRequest, query: number) => number;
    readonly bytes?: number;
  } = {}
) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const budget = { remaining: options.bytes ?? Infinity };
  let queries = 0;
  let inFlight = 0;
  let most = 0;
  const answer = (request: HttpClientRequest.HttpClientRequest) => {
    const whole = /^\/pages\/(.+)\/properties\/proj$/.exec(request.url);
    if (whole === null) {
      const query = queries++;
      return cutRows(body(request).page_size, options.shift?.(query) ?? 0);
    }
    const at = Number(UrlParams.getAll(request.urlParams, "start_cursor")[0] ?? 0);
    const last = at + 1 >= pages(Number.parseInt(whole[1]!.slice(-12), 16) - 100);
    return references(last ? null : String(at + 1));
  };
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      requests.push(request);
      most = Math.max(most, ++inFlight);
      yield* Effect.sleep(options.latency?.(request, queries) ?? 250).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlight--;
          })
        )
      );
      const answered = answer(request);
      const size = answerBytes(answered);
      if (size > budget.remaining) return yield* new Refusal({ code: "too_large" });
      budget.remaining -= size;
      return answered;
    });
  const queried = () => requests.filter(({ method }) => method === "POST").map(body);
  /** The rows whose cut relation was asked for, by index. */
  const completed = () =>
    new Set(
      requests.flatMap(({ url }) => {
        const whole = /^\/pages\/(.+)\/properties\/proj$/.exec(url);
        return whole === null ? [] : [Number.parseInt(whole[1]!.slice(-12), 16) - 100];
      })
    );
  return { send: Object.assign(send, { budget }), queried, completed, most: () => most };
};
/** A list of every row's relation, run to its end or to the call's deadline, whichever is first. */
const listWithin = Effect.fnUntraced(function* (sent: ReturnType<typeof slowNotion>) {
  const read = yield* list(
    { orderBy: { property: "createdTime", direction: "asc" }, cursor: "start" },
    snapshot([...fields, relation])
  );
  const listed = yield* Effect.forkChild(
    read(sent.send, deadline).pipe(Effect.result, Effect.timeoutOption(deadline))
  );
  yield* TestClock.adjust(deadline);
  const answer = yield* Fiber.join(listed);
  if (Option.isNone(answer)) return assert.fail("The list didn't finish inside the deadline");
  return answer.value;
});

it.effect("completes every row's cut values when they fit, keeping Notion's cursor", () =>
  Effect.gen(function* () {
    const sent = slowNotion(() => 1);
    const listed = yield* listWithin(sent);
    if (listed._tag === "Failure") return assert.fail(listed.failure.message);
    assert.lengthOf(listed.success.rows, 100);
    assert.equal(listed.success.cursor, "after 100");
    assert.lengthOf(sent.queried(), 1);
    for (const { properties } of listed.success.rows)
      assert.deepEqual(
        properties.Project,
        Array.from({ length: 100 }, () => otherId)
      );
    // Completion runs a few requests at once, inside the call's one slot.
    assert.isAtMost(sent.most(), 3);
  })
);

it.effect("ends a page at the rows completed in time, its cursor continuing right after them", () =>
  Effect.gen(function* () {
    // Each row's relation takes 20 requests, 5 seconds: six rows finish with time to ask again.
    const sent = slowNotion(() => 20);
    const listed = yield* listWithin(sent);
    if (listed._tag === "Failure") return assert.fail(listed.failure.message);
    const [first, again, ...more] = sent.queried();
    assert.deepEqual(again, { ...first, page_size: 6 });
    assert.equal(first.start_cursor, "start");
    assert.lengthOf(more, 0);
    assert.lengthOf(listed.success.rows, 6);
    assert.equal(listed.success.cursor, "after 6");
    listed.success.rows.forEach(({ id: rowId, properties }, i) => {
      assert.equal(rowId, id(100 + i));
      assert.deepEqual(
        properties.Project,
        Array.from({ length: 2_000 }, () => otherId)
      );
    });
    assert.isAtMost(sent.most(), 3);
  })
);

it.effect("refuses a page whose rows changed before Notion was asked where it ended", () =>
  Effect.gen(function* () {
    const sent = slowNotion(() => 20, { shift: (query) => query });
    const listed = yield* listWithin(sent);
    if (listed._tag === "Success") return assert.fail("Answered rows Notion no longer lists there");
    assert.include(listed.failure, { code: "source_unavailable", dataSource: "Tasks" });
    assert.include(listed.failure.message, "changed");
    assert.lengthOf(sent.queried(), 2);
  })
);

it.effect("refuses a first row that can't be read whole in time, naming the property", () =>
  Effect.gen(function* () {
    // The first row's relation takes 100 requests, 25 seconds; the rest take one each.
    const sent = slowNotion((index) => (index === 0 ? 100 : 1));
    const listed = yield* listWithin(sent);
    if (listed._tag === "Success") return assert.fail("Answered without the first row whole");
    assert.include(listed.failure, { code: "too_large", property: "Project" });
    assert.include(listed.failure.message, "fewer columns");
    // Nothing is asked again: no row completed to end the page at.
    assert.lengthOf(sent.queried(), 1);
  })
);

it.effect("keeps time for a slower second query, ending the page at the rows completed", () =>
  Effect.gen(function* () {
    // The first query answers at once; asking again where the page ended takes 2.5 seconds.
    const sent = slowNotion(() => 20, {
      latency: (request, query) => (request.method === "POST" ? (query === 0 ? 50 : 2_500) : 250)
    });
    const listed = yield* listWithin(sent);
    if (listed._tag === "Failure") return assert.fail(listed.failure.message);
    assert.lengthOf(listed.success.rows, 6);
    assert.equal(listed.success.cursor, "after 6");
    assert.lengthOf(sent.queried(), 2);
  })
);

it.effect("refuses a page Notion can't say where it ended in time, before the deadline", () =>
  Effect.gen(function* () {
    const sent = slowNotion(() => 20, {
      latency: (request, query) => (request.method === "POST" ? (query === 0 ? 50 : 6_000) : 250)
    });
    const listed = yield* listWithin(sent);
    if (listed._tag === "Success") return assert.fail("Answered a page without its cursor");
    assert.include(listed.failure, { code: "too_large", dataSource: "Tasks" });
    assert.include(listed.failure.message, "smaller limit");
  })
);

it.effect(
  "names the first row's cut column when a slow first query leaves no time to read it",
  () =>
    Effect.gen(function* () {
      const sent = slowNotion(() => 1, {
        latency: (request) => (request.method === "POST" ? 8_000 : 250)
      });
      const listed = yield* listWithin(sent);
      if (listed._tag === "Success") return assert.fail("Answered without the first row whole");
      assert.include(listed.failure, { code: "too_large", property: "Project" });
      assert.lengthOf(sent.queried(), 1);
    })
);

it.effect("starts no row past a stalled one, ending the page before it", () =>
  Effect.gen(function* () {
    // The second row's relation takes 25 seconds; every other row's one request.
    const sent = slowNotion((index) => (index === 1 ? 100 : 1));
    const listed = yield* listWithin(sent);
    if (listed._tag === "Failure") return assert.fail(listed.failure.message);
    assert.deepEqual(
      listed.success.rows.map(({ id: rowId }) => rowId),
      [id(100)]
    );
    assert.equal(listed.success.cursor, "after 1");
    // Only the stalled row's own batch was read.
    assert.deepEqual([...sent.completed()].sort(), [0, 1, 2]);
  })
);

it.effect("ends the page at the rows completed when the call's bytes run out", () =>
  Effect.gen(function* () {
    // The first query, the same again kept for asking where the page ended, three rows' values,
    // and less than a fourth's.
    const first = answerBytes(cutRows(100));
    const sent = slowNotion(() => 1, {
      bytes: 2 * first + 3 * answerBytes(references(null)) + 100
    });
    const listed = yield* listWithin(sent);
    if (listed._tag === "Failure") return assert.fail(listed.failure.message);
    assert.lengthOf(listed.success.rows, 3);
    assert.equal(listed.success.cursor, "after 3");
    assert.deepEqual(sent.queried()[1], { ...sent.queried()[0], page_size: 3 });
  })
);

it.effect("refuses a relation Notion says holds rows but shows none of, naming its target", () =>
  Effect.gen(function* () {
    const relation = { id: "rel", name: "Project", type: "relation", relationTarget: otherId };
    const projects = { ...snapshot().dataSources[0]!, id: otherId, key: "Projects" };
    const saved = snapshot([...fields, relation]);
    // What Notion answers once the target data source is no longer shared with the connection.
    const sent = notion(({ url }) =>
      url.endsWith("/properties/rel")
        ? page([])
        : page([row({ Project: { ...property("rel", "relation", []), has_more: true } })])
    );
    const read = yield* list(
      { select: ["Project"] },
      { ...saved, dataSources: [...saved.dataSources, projects] }
    );
    const refused = yield* read(sent.send, deadline).pipe(Effect.flip);
    assert.equal(refused.code, "not_found");
    assert.equal(refused.dataSource, "Projects");
  })
);

it.effect("gets one row, and null when it is missing or another data source's", () =>
  Effect.gen(function* () {
    const get = yield* planGet(snapshot(), { source: "Tasks", id: rowId });
    const sent = notion(() => task);
    assert.deepEqual(
      { ...(yield* get(sent.send))?.properties },
      { Name: "Task", Status: "To do", Assignee: [], Done: false }
    );
    assert.deepEqual(
      sent.requests.map(({ url }) => url),
      [`/pages/${rowId}`]
    );
    const foreign = notion(() => ({
      ...task,
      parent: { type: "data_source_id", data_source_id: otherId }
    }));
    assert.isNull(yield* get(foreign.send));
    assert.isNull(yield* get(notFound));
  })
);

it.effect("returns a page's Markdown with its truncation mark", () =>
  Effect.gen(function* () {
    const get = yield* planMarkdown(snapshot(), { id: rowId });
    const markdown = "# A page\n<unknown/>";
    const sent = notion(({ url }) =>
      url === `/pages/${rowId}/markdown`
        ? {
            object: "page_markdown",
            id: rowId,
            markdown,
            truncated: true,
            unknown_block_ids: [otherId]
          }
        : task
    );
    assert.deepEqual(yield* get(sent.send), {
      id: rowId,
      title: "Task",
      url: task.url,
      markdown,
      truncated: true
    });
    assert.isNull(yield* get(notFound));
  })
);

it.effect("searches titles, naming a row's data source and a new data source's database URL", () =>
  Effect.gen(function* () {
    const databaseId = id(5);
    const databaseUrl = "https://notion.so/archive";
    const sent = notion(({ method }) =>
      method === "POST"
        ? page(
            [
              task,
              {
                object: "data_source",
                id: otherId,
                title: [{ plain_text: "Task archive" }],
                last_edited_time: time,
                parent: { type: "database_id", database_id: databaseId }
              }
            ],
            "upstream"
          )
        : { object: "database", id: databaseId, url: databaseUrl }
    );
    const search = yield* planSearch(snapshot(), { text: "task", limit: 2 });
    const result = yield* search(sent.send);
    assert.deepEqual(body(sent.requests[0]!), {
      query: "task",
      page_size: 2,
      sort: { timestamp: "last_edited_time", direction: "descending" }
    });
    assert.equal(sent.requests[1]?.url, `/databases/${databaseId}`);
    assert.deepEqual(result, {
      results: [
        {
          kind: "page",
          id: rowId,
          title: "Task",
          url: task.url,
          lastEditedTime: time,
          dataSource: "Tasks"
        },
        {
          kind: "data_source",
          id: otherId,
          title: "Task archive",
          url: databaseUrl,
          lastEditedTime: time
        }
      ],
      cursor: "upstream"
    });
  })
);

it.effect("lists people without their email addresses", () =>
  Effect.gen(function* () {
    const sent = notion(() =>
      page(
        [
          { id: userId, name: "Probe", type: "person", person: { email: "omit@example.test" } },
          { id: otherId, type: "bot" }
        ],
        "upstream"
      )
    );
    const people = yield* (yield* planPeople(snapshot(), { limit: 2, cursor: "start" }))(sent.send);
    assert.deepEqual(people, {
      people: [
        { id: userId, name: "Probe", type: "person" },
        { id: otherId, name: null, type: "bot" }
      ],
      cursor: "upstream"
    });
    assert.equal(sent.requests[0]?.url, "/users");
    assert.deepEqual(UrlParams.getAll(sent.requests[0]!.urlParams, "page_size"), ["2"]);
    assert.deepEqual(UrlParams.getAll(sent.requests[0]!.urlParams, "start_cursor"), ["start"]);
  })
);
