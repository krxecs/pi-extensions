export const sseFrame = (frame) => `data: ${JSON.stringify(frame)}\n\n`;
export const sseDone = () => "data: [DONE]\n\n";
export const sse = (content) =>
  `${sseFrame({
    id: "fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "smoke-model",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
  })}${sseDone()}`;
