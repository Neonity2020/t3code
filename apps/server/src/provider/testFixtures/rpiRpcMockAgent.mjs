import process from "node:process";

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (process.argv.includes("--version")) {
  process.stdout.write("rpi 0.2.0\n");
  process.exit(0);
}

let sessionId = "session-mock-1";
let approvalMode = "auto";
let currentModel = process.env.RPI_MODEL || "gpt-4o-mini";
let pendingApproval = null;
let activeTurnId = null;

const emitEvent = (turnId, type, payload) => {
  send({
    jsonrpc: "2.0",
    method: "event",
    params: { sessionId, turnId, type, payload },
  });
};

const finishStandardTurn = (turnId, model) => {
  emitEvent(turnId, "tool.completed", {
    callId: `${turnId}:tool-1`,
    name: "write",
    output: "wrote note.txt",
    isError: false,
    diff: "--- a/note.txt\n+++ b/note.txt\n@@ -0,0 +1 @@\n+hi",
    elapsedMs: 4,
  });
  emitEvent(turnId, "text.delta", { delta: `done:${model}` });
  emitEvent(turnId, "assistant.messageEnded", {});
  emitEvent(turnId, "turn.completed", {
    state: "completed",
    steps: 2,
    toolCalls: 1,
    usage: { input_tokens: 120, output_tokens: 30 },
    contextWindow: 128000,
  });
  activeTurnId = null;
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const message = JSON.parse(line);
    const id = message.id;
    const method = message.method;
    const params = message.params ?? {};

    if (id === undefined) {
      if (method === "notifications/exit") {
        process.exit(0);
      }
      continue;
    }

    const respond = (result) => send({ jsonrpc: "2.0", id, result });

    switch (method) {
      case "initialize": {
        const baseUrl = process.env.RPI_BASE_URL || "https://api.openai.com/v1";
        const hasApiKey = Boolean(
          process.env.RPI_API_KEY ||
          process.env.OPENAI_API_KEY ||
          process.env.ANTHROPIC_API_KEY ||
          process.env.DEEPSEEK_API_KEY,
        );
        respond({
          protocolVersion: 1,
          serverInfo: { name: "rpi", version: "0.2.0" },
          capabilities: {
            sessions: true,
            streaming: true,
            toolApproval: true,
            modelSwitch: true,
          },
          provider: process.env.RPI_PROVIDER || "openai",
          model: currentModel,
          baseUrl,
          hasApiKey,
          allowShell: process.env.RPI_ALLOW_SHELL !== "false",
        });
        break;
      }

      case "session/start": {
        if (typeof params.resumeSessionId === "string" && params.resumeSessionId) {
          sessionId = params.resumeSessionId;
        }
        if (typeof params.approvalMode === "string" && params.approvalMode) {
          approvalMode = params.approvalMode;
        }
        if (typeof params.model === "string" && params.model) {
          currentModel = params.model;
        }
        respond({
          sessionId,
          resumeCursor: { schemaVersion: 1, sessionId },
        });
        break;
      }

      case "turn/start": {
        const turnId = typeof params.turnId === "string" ? params.turnId : "rpi-turn-1";
        const model =
          typeof params.model === "string" && params.model ? params.model : currentModel;
        currentModel = model;
        activeTurnId = turnId;
        respond({
          sessionId,
          turnId,
          resumeCursor: { schemaVersion: 1, sessionId },
        });
        emitEvent(turnId, "turn.started", {});

        if (typeof params.input === "string" && params.input.includes("interrupt-wait")) {
          emitEvent(turnId, "tool.started", {
            callId: `${turnId}:tool-1`,
            name: "bash",
            input: { command: "sleep 10" },
          });
          emitEvent(turnId, "tool.approvalRequested", {
            requestId: "approval-interrupt",
            callId: `${turnId}:tool-1`,
            tool: "bash",
            summary: "run sleep 10",
            warnings: [],
            highRisk: false,
          });
          pendingApproval = {
            requestId: "approval-interrupt",
            turnId,
            onDecision: () => {},
          };
          break;
        }

        emitEvent(turnId, "reasoning.delta", { delta: "thinking..." });
        emitEvent(turnId, "text.delta", { delta: "Checking " });
        emitEvent(turnId, "assistant.messageEnded", {});
        emitEvent(turnId, "tool.started", {
          callId: `${turnId}:tool-1`,
          name: "write",
          input: { path: "note.txt", content: "hi" },
        });

        if (approvalMode === "ask") {
          emitEvent(turnId, "tool.approvalRequested", {
            requestId: "approval-1",
            callId: `${turnId}:tool-1`,
            tool: "write",
            summary: "write note.txt",
            warnings: [],
            highRisk: false,
          });
          pendingApproval = {
            requestId: "approval-1",
            turnId,
            onDecision: () => finishStandardTurn(turnId, model),
          };
        } else {
          finishStandardTurn(turnId, model);
        }
        break;
      }

      case "approval/respond": {
        respond({});
        if (pendingApproval && pendingApproval.requestId === params.requestId) {
          const callback = pendingApproval.onDecision;
          pendingApproval = null;
          callback(params.decision);
        }
        break;
      }

      case "turn/interrupt": {
        respond({});
        const turnId = activeTurnId;
        pendingApproval = null;
        if (turnId) {
          activeTurnId = null;
          emitEvent(turnId, "turn.completed", { state: "interrupted" });
        }
        break;
      }

      case "session/stop":
        respond({});
        break;

      default:
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
  }
});
