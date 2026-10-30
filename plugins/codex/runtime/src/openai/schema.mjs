export function computerTool() {
  return {
    type: "function",
    function: {
      name: "computer",
      description: "Drive the desktop or browser with one computer-use action, or a batch of actions. Coordinates are pixels of the declared screenshot, origin at the top left.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { $ref: "#/$defs/action" },
          actions: { type: "array", items: { $ref: "#/$defs/action" } },
        },
        $defs: {
          action: {
            type: "object",
            required: ["type"],
            properties: {
              type: {
                type: "string",
                enum: ["click", "double_click", "drag", "keypress", "move", "screenshot", "scroll", "type", "wait"],
              },
              x: { type: "integer" },
              y: { type: "integer" },
              button: { type: "string", enum: ["left", "right", "wheel", "back", "forward"] },
              keys: { type: "array", items: { type: "string" } },
              path: { type: "array" },
              scroll_x: { type: "integer" },
              scroll_y: { type: "integer" },
              text: { type: "string" },
              ms: { type: "integer" },
            },
          },
        },
      },
    },
  };
}

export function jsTool() {
  return {
    type: "function",
    function: {
      name: "js",
      description: "Run JavaScript in the persistent computer-use REPL. The sky object targets the current desktop. Call get_app_state before you decide the next action.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: {
          title: { type: "string" },
          code: { type: "string" },
        },
      },
    },
  };
}

export function anthropicTools() {
  const empty = { type: "object", additionalProperties: false, properties: {} };
  const coordinate = {
    type: "object",
    additionalProperties: false,
    properties: {
      coordinate: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
      text: { type: "string" },
    },
  };
  return [
    ["screenshot", "Capture the display.", empty],
    ["zoom", "Magnify a region. This runtime records the request and does not change coordinates.", {
      type: "object",
      properties: { region: { type: "array", items: { type: "number" } } },
    }],
    ["left_click", "Left click.", coordinate],
    ["right_click", "Right click.", coordinate],
    ["middle_click", "Middle click.", coordinate],
    ["double_click", "Double click.", coordinate],
    ["triple_click", "Triple click.", coordinate],
    ["left_click_drag", "Drag.", {
      type: "object",
      properties: {
        start_coordinate: { type: "array" },
        coordinate: { type: "array" },
        text: { type: "string" },
      },
    }],
    ["mouse_move", "Move the pointer.", coordinate],
    ["left_mouse_down", "Press the left button without releasing.", empty],
    ["left_mouse_up", "Release the left button.", empty],
    ["cursor_position", "Read the pointer position.", empty],
    ["scroll", "Scroll by wheel clicks.", {
      type: "object",
      properties: {
        scroll_direction: { type: "string" },
        scroll_amount: { type: "integer" },
        coordinate: { type: "array" },
        text: { type: "string" },
      },
    }],
    ["type", "Type text.", { type: "object", properties: { text: { type: "string" } }, required: ["text"] }],
    ["key", "Press an xdotool-style key.", { type: "object", properties: { text: { type: "string" }, repeat: { type: "integer" } } }],
    ["hold_key", "Hold a key.", { type: "object", properties: { text: { type: "string" }, duration: { type: "number" } } }],
    ["wait", "Wait.", { type: "object", properties: { duration: { type: "number" } } }],
  ].map(([name, description, parameters]) => ({
    type: "function",
    function: { name, description, parameters },
  }));
}
