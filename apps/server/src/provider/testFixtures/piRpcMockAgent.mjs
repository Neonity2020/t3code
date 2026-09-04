import process from "node:process";

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (process.argv.includes("--version")) {
  process.stdout.write("pi 0.84.1\n");
  process.exit(0);
}

for await (const line of process.stdin) {
  const command = JSON.parse(line);
  const response = (data) =>
    send({
      type: "response",
      id: command.id,
      command: command.type,
      success: true,
      ...(data ? { data } : {}),
    });

  switch (command.type) {
    case "get_state":
      response({ sessionFile: "/tmp/pi-mock-session.jsonl" });
      break;
    case "get_available_models":
      response({
        models: [{ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      });
      break;
    case "set_model":
      if (command.provider !== "anthropic" || command.modelId !== "claude-sonnet-4-6") {
        send({
          type: "response",
          id: command.id,
          command: command.type,
          success: false,
          error: "unexpected model",
        });
        break;
      }
      response();
      break;
    case "prompt":
      response();
      if (command.message === "keep running") break;
    case "steer":
      if (command.type === "steer") response();
      send({ type: "agent_start" });
      send({
        type: "extension_ui_request",
        id: "notice-1",
        method: "notify",
        message: "Pi extension loaded",
      });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0 },
      });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello from Pi" },
      });
      send({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "hello from Pi" },
      });
      send({
        type: "tool_execution_start",
        toolCallId: "tool-1",
        toolName: "bash",
        args: { command: "pwd" },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "/tmp\n" }] },
        isError: false,
      });
      send({ type: "agent_settled" });
      break;
    default:
      response();
  }
}
