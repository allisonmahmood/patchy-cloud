// @effect-diagnostics nodeBuiltinImport:off -- a raw socket sends what no HTTP client will.
/**
 * Requests on a raw socket, for what an HTTP client won't send or wait out: here, an upload whose
 * body never finishes, and one whose client leaves partway through.
 */
import { connect } from "node:net";

/** The server's answer to a stalled upload, and when it closed the connection. */
export interface StalledAnswer {
  /** The answer's status, or 0 for none. */
  readonly status: number;
  /** The answer's whole body. */
  readonly body: string;
  /** When the server closed the connection, or `undefined` if it was still open at `waitMs`. */
  readonly closedAfterMs: number | undefined;
}

/** The answer in `bytes`, and how many bytes of its body hadn't arrived; `undefined` before its head. */
const answerOf = (bytes: Buffer) => {
  const end = bytes.indexOf("\r\n\r\n");
  if (end === -1) return undefined;
  const head = bytes.subarray(0, end).toString("latin1");
  const length = /^content-length: *(\d+) *$/im.exec(head)?.[1];
  // Every refusal here has a fixed body; without a length there is no telling it all arrived.
  if (length === undefined) throw new Error(`The answer has no content-length:\n${head}`);
  const body = bytes.subarray(end + 4, end + 4 + Number(length));
  return {
    status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0),
    body: body.toString("utf8"),
    missing: Number(length) - body.byteLength
  };
};

/**
 * Sends `head` and then a body that never finishes: `{ chunked: n }` sends one chunk of `n` bytes
 * and never the terminating chunk; `{ declared: n }` declares `n` bytes and sends none. Waits up
 * to `waitMs` for the server to close the connection. Rejects when the server closed it before its
 * whole answer arrived, so a close that cut the refusal short never passes for an answer.
 */
export const stalledUpload = (
  port: number,
  head: string,
  body: { readonly chunked: number } | { readonly declared: number },
  waitMs = 3_000
): Promise<StalledAnswer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const started = performance.now();
    const socket = connect(port, "127.0.0.1");
    let finished = false;
    const finish = (closedAfterMs: number | undefined) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      try {
        const answer = answerOf(Buffer.concat(chunks));
        if (closedAfterMs !== undefined && (answer === undefined || answer.missing > 0))
          throw new Error(
            answer === undefined
              ? "The server closed the connection before its answer's head arrived."
              : `The server closed the connection ${answer.missing} bytes short of its answer's body.`
          );
        resolve({ status: answer?.status ?? 0, body: answer?.body ?? "", closedAfterMs });
      } catch (error) {
        reject(error);
      }
    };
    const timer = setTimeout(() => finish(undefined), waitMs);
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", () => {});
    socket.on("close", () => finish(performance.now() - started));
    const start = `${head.trim().replaceAll("\n", "\r\n")}\r\n`;
    socket.write(
      "chunked" in body
        ? `${start}transfer-encoding: chunked\r\n\r\n${body.chunked.toString(16)}\r\n${"x".repeat(body.chunked)}\r\n`
        : `${start}content-length: ${body.declared}\r\n\r\n`
    );
  });

/** How a left upload frames its body: as chunks, at a declared length, or after `100 Continue`. */
export type LeftFraming = "chunked" | "declared" | "continue";

/**
 * Sends `head` and the first byte of a body that would go on, then leaves once `read` settles,
 * destroying the connection without reading an answer. `read` is the server's word that a reader
 * has that byte. `chunked` sends it as a chunk; `declared` declares 200 bytes; `continue` declares
 * 200 bytes, expects `100 Continue`, and sends the byte only once that has arrived. Resolves once
 * the connection has closed; rejects when the server closes it first, or when `read` hasn't
 * settled within `waitMs`.
 */
export const leftUpload = (
  port: number,
  head: string,
  framing: LeftFraming,
  read: Promise<void>,
  waitMs = 5_000
): Promise<void> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    let continued = false;
    let leaving = false;
    const leave = (error?: Error) => {
      if (leaving) return;
      leaving = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== undefined) reject(error);
    };
    const timer = setTimeout(
      () =>
        leave(
          new Error(
            `No reader had the body's first byte within ${waitMs} ms; the server sent ${JSON.stringify(answer)}.`
          )
        ),
      waitMs
    );
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!leaving)
        leave(
          new Error(
            `The server closed the connection first, having sent ${JSON.stringify(answer)}.`
          )
        );
      resolve();
    });
    socket.on("data", (chunk) => {
      answer += chunk.toString("latin1");
      if (
        framing === "continue" &&
        !continued &&
        answer.startsWith("HTTP/1.1 100 Continue\r\n\r\n")
      ) {
        continued = true;
        socket.write("{");
      }
    });
    const start = `${head.trim().replaceAll("\n", "\r\n")}\r\n`;
    socket.write(
      framing === "chunked"
        ? `${start}transfer-encoding: chunked\r\n\r\n1\r\n{\r\n`
        : framing === "declared"
          ? `${start}content-length: 200\r\n\r\n{`
          : `${start}content-length: 200\r\nexpect: 100-continue\r\n\r\n`
    );
    void read.then(() => leave());
  });

/** A request head without its length, and its whole body. */
export interface WholeRequest {
  readonly head: string;
  readonly body: string;
}
/** Two requests' answers on one connection; the second's is absent if the server closed first. */
export interface ReusedAnswers {
  readonly first: { readonly status: number; readonly connection: string | undefined };
  readonly second: { readonly status: number } | undefined;
}

/**
 * Sends `first` with its body, waits for its whole answer, then sends `second` on the same
 * connection, as a keep-alive client reuses one. Waits up to `waitMs` for each answer.
 */
export const twoRequests = (
  port: number,
  first: WholeRequest,
  second: WholeRequest,
  waitMs = 3_000
): Promise<ReusedAnswers> =>
  new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let answered: ReusedAnswers["first"] | undefined;
    let finished = false;
    const socket = connect(port, "127.0.0.1");
    const finish = (second: ReusedAnswers["second"]) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (answered === undefined) reject(new Error("The first request got no whole answer."));
      else resolve({ first: answered, second });
    };
    const timer = setTimeout(() => finish(undefined), 2 * waitMs);
    const send = ({ head, body }: WholeRequest) =>
      socket.write(
        `${head.trim().replaceAll("\n", "\r\n")}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
      );
    socket.on("error", () => {});
    socket.on("close", () => finish(undefined));
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const answer = answerOf(buffered);
      if (answer === undefined || answer.missing > 0) return;
      const end = buffered.indexOf("\r\n\r\n");
      const head = buffered.subarray(0, end).toString("latin1");
      buffered = buffered.subarray(end + 4 + Buffer.byteLength(answer.body));
      if (answered === undefined) {
        answered = {
          status: answer.status,
          connection: /^connection: *(\S+) *$/im.exec(head)?.[1]?.toLowerCase()
        };
        send(second);
      } else finish({ status: answer.status });
    });
    send(first);
  });
