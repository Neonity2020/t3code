import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

export class RpiRpcError extends Schema.TaggedError<
  RpiRpcError,
  { readonly brand: unique symbol }
>()("RpiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `rpi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class RpiRpcTimeoutError extends Schema.TaggedError<
  RpiRpcTimeoutError,
  { readonly brand: unique symbol }
>()("RpiRpcTimeoutError", {
  operation: Schema.String,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
}) {
  override get message(): string {
    return `rpi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type RpiRpcRecord = Record<string, unknown>;

export interface RpiEventNotification {
  readonly sessionId: string;
  readonly turnId: string;
  readonly type: string;
  readonly payload: RpiRpcRecord;
}

export function rpiRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function rpiRecordString(input: unknown, key: string): string | undefined {
  const value = rpiRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function rpiRecordNumber(input: unknown, key: string): number | undefined {
  const value = rpiRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

export interface RpiRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

export interface RpiRpcConnection {
  readonly request: (
    method: string,
    params?: RpiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, RpiRpcError | RpiRpcTimeoutError>;
  readonly notify: (method: string, params?: RpiRpcRecord) => Effect.Effect<void, RpiRpcError>;
  readonly events: Queue.Queue<RpiEventNotification, RpiRpcError>;
  readonly exited: Effect.Effect<number, RpiRpcError>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const MAX_RPI_RECORD_CHARS = 8 * 1024 * 1024;

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string): ReadonlyArray<string> => {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_RPI_RECORD_CHARS) {
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return lines;
  };
}

function parseJsonObject(line: string): RpiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export const makeRpiRpcConnection = Effect.fnUntraced(function* (options: RpiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new RpiRpcError({ operation: "spawn", cause })));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new RpiRpcError({ operation: "spawn", cause })));

  let childExited = false;
  let closed = false;
  let nextRequestId = 1;
  const stdinQueue = yield* Queue.unbounded<string, Cause.Done>();
  const events = yield* Queue.unbounded<RpiEventNotification, RpiRpcError>();
  const pendingRequests = new Map<number, Deferred.Deferred<unknown, RpiRpcError>>();
  const writeSemaphore = yield* Semaphore.make(1);

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  const failPending = Effect.fnUntraced(function* (error: RpiRpcError) {
    const entries = [...pendingRequests.values()];
    pendingRequests.clear();
    yield* Effect.forEach(
      entries,
      (deferred) => Deferred.fail(deferred, error).pipe(Effect.ignore),
      {
        discard: true,
      },
    );
  });

  const terminate = Effect.gen(function* () {
    if (closed) return;
    yield* writeLine({ jsonrpc: "2.0", method: "notifications/exit" }).pipe(Effect.ignore);
    closed = true;
    yield* Queue.end(stdinQueue).pipe(Effect.ignore);
    if (hasExited()) return;
    if (killProcessGroup("SIGTERM")) {
      yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
        Effect.repeat({ until: processGroupGone }),
        Effect.timeoutOption(TERMINATION_GRACE),
      );
      if (!hasExited()) {
        killProcessGroup("SIGKILL");
      }
    }
  }).pipe(Effect.asVoid);

  const writeLine = (record: RpiRpcRecord): Effect.Effect<void, RpiRpcError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (closed || childExited) {
          return yield* new RpiRpcError({ operation: "write", detail: "process is closed" });
        }
        const encoded = `${encodeJsonLine(record)}\n`;
        const accepted = yield* Queue.offer(stdinQueue, encoded);
        if (!accepted) {
          return yield* new RpiRpcError({ operation: "write", detail: "stdin queue closed" });
        }
      }),
    );

  yield* Stream.run(Stream.encodeText(Stream.fromQueue(stdinQueue)), child.stdin).pipe(
    Effect.catchCause((cause) =>
      closed
        ? Effect.void
        : failPending(
            new RpiRpcError({ operation: "write", detail: "stdin stream failed", cause }),
          ),
    ),
    Effect.forkScoped,
  );

  const framer = makeJsonlFramer();
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.forEach(
        framer(chunk),
        (line) =>
          Effect.gen(function* () {
            const parsed = parseJsonObject(line);
            if (parsed === undefined) return;
            const id = rpiRecordNumber(parsed, "id");
            if (id !== undefined) {
              const deferred = pendingRequests.get(id);
              if (!deferred) return;
              const rpcError = rpiRecordField(parsed, "error");
              if (Predicate.isObject(rpcError)) {
                const detail =
                  rpiRecordString(rpcError, "message") ?? "rpi JSON-RPC request failed";
                yield* Deferred.fail(
                  deferred,
                  new RpiRpcError({
                    operation: "response",
                    detail,
                    cause: rpcError,
                  }),
                ).pipe(Effect.ignore);
              } else {
                yield* Deferred.succeed(deferred, rpiRecordField(parsed, "result")).pipe(
                  Effect.ignore,
                );
              }
              return;
            }
            if (rpiRecordString(parsed, "method") === "event") {
              const params = rpiRecordField(parsed, "params");
              if (!Predicate.isObject(params)) return;
              const eventType = rpiRecordString(params, "type");
              if (!eventType) return;
              const payload = rpiRecordField(params, "payload");
              yield* Queue.offer(events, {
                sessionId: rpiRecordString(params, "sessionId") ?? "",
                turnId: rpiRecordString(params, "turnId") ?? "",
                type: eventType,
                payload: Predicate.isObject(payload) ? payload : {},
              }).pipe(Effect.ignore);
            }
          }),
        { discard: true },
      ),
    ),
    Effect.catchCause((cause) =>
      closed
        ? Effect.void
        : Effect.gen(function* () {
            const error = new RpiRpcError({
              operation: "read",
              detail: "stdout stream failed",
              cause,
            });
            yield* failPending(error);
            yield* Queue.fail(events, error).pipe(Effect.ignore);
          }),
    ),
    Effect.forkScoped,
  );

  const exitedDeferred = yield* Deferred.make<number, RpiRpcError>();
  yield* child.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.gen(function* () {
        childExited = true;
        const exitNumber = Number(code);
        yield* Deferred.succeed(exitedDeferred, exitNumber).pipe(Effect.ignore);
        if (!closed) {
          const error = new RpiRpcError({
            operation: "exit",
            detail: `rpi process exited with code ${exitNumber}`,
          });
          yield* failPending(error);
          yield* Queue.fail(events, error).pipe(Effect.ignore);
        }
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        childExited = true;
        const error = new RpiRpcError({ operation: "exit", cause });
        yield* Deferred.fail(exitedDeferred, error).pipe(Effect.ignore);
        if (!closed) {
          yield* failPending(error);
          yield* Queue.fail(events, error).pipe(Effect.ignore);
        }
      }),
    ),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() => terminate);

  const request: RpiRpcConnection["request"] = Effect.fn("request")(function* (
    method: string,
    params: RpiRpcRecord = {},
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ) {
    const id = nextRequestId++;
    const deferred = yield* Deferred.make<unknown, RpiRpcError>();
    pendingRequests.set(id, deferred);
    return yield* writeLine({ jsonrpc: "2.0", id, method, params }).pipe(
      Effect.andThen(
        Deferred.await(deferred).pipe(
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.flatMap(Effect.fromOption),
          Effect.catchTags({
            NoSuchElementError: () =>
              Effect.fail(new RpiRpcTimeoutError({ operation: method, timeoutMs })),
          }),
        ),
      ),
      Effect.ensuring(Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  const notify: RpiRpcConnection["notify"] = (method, params = {}) =>
    writeLine({ jsonrpc: "2.0", method, params });

  return {
    request,
    notify,
    events,
    exited: Deferred.await(exitedDeferred),
    terminate,
  } satisfies RpiRpcConnection;
});
