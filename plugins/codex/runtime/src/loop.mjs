export const MODELS = {
  sonnet: "anthropic/claude-sonnet-5.5",
  deepseek: "deepseek/deepseek-v4.1-flash-1017",
};

const DATED = {
  "anthropic/claude-sonnet-5.5": "anthropic/claude-sonnet-5.5",
  "deepseek/deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash-1017",
};

export function resolveModel(name) {
  if (!name) return MODELS.sonnet;
  if (MODELS[name]) return MODELS[name];
  if (DATED[name]) return DATED[name];
  if (String(name).includes("/")) return name;
  throw new Error(`Unknown model ${name}. Use sonnet, deepseek, or a full OpenRouter id.`);
}

export async function runLoop(options) {
  const model = resolveModel(options.model);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const messages = [{ role: "user", content: options.task ?? "List the applications you can see and stop." }];
  const tools = options.tools;
  const transcript = [];
  const maxTurns = options.maxTurns ?? 4;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const response = options.mock
      ? mockResponse(turn, model, options.schema ?? "js")
      : await complete(fetchImpl, model, messages, tools, options.signal);
    transcript.push(response);
    const message = response.choices?.[0]?.message ?? {};
    messages.push(message);
    const calls = message.tool_calls ?? [];
    if (!calls.length) break;
    for (const call of calls) {
      const result = await options.execute(call);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: typeof result === "string" ? result : JSON.stringify(result),
      });
    }
  }
  return { model, transcript, messages };
}

function mockResponse(turn, model, schema) {
  if (turn === 0) {
    const call = schema === "openai"
      ? { name: "computer", arguments: JSON.stringify({ action: { type: "screenshot" } }) }
      : schema === "anthropic"
        ? { name: "screenshot", arguments: "{}" }
        : { name: "js", arguments: JSON.stringify({ code: "await sky.list_apps()" }) };
    return {
      model,
      choices: [{
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_mock_1", type: "function", function: call }],
        },
      }],
    };
  }
  return {
    model,
    choices: [{ message: { role: "assistant", content: "Stopped after listing apps." } }],
  };
}

async function complete(fetchImpl, model, messages, tools, signal) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new Error("OPENROUTER_API_KEY is not set. Re-run with --mock until a key is available.");
  }
  const response = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages, tools }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter returned ${response.status}: ${body.slice(0, 500)}`);
  }
  return response.json();
}
