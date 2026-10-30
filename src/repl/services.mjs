export async function handleTrustedRpc(sky, service, request) {
  if (service === "sky") {
    if (request == null || typeof request !== "object" || Array.isArray(request) || typeof request.method !== "string") {
      throw new Error("[object Object]");
    }
    if (typeof sky[request.method] !== "function") throw new Error("[object Object]");
    return sky[request.method](request.args ?? {});
  }
  if (service === "browser") {
    if (request == null || typeof request !== "object" || typeof request.type !== "string") {
      throw new Error("Unsupported browser service request");
    }
    return { ok: true, type: request.type };
  }
  throw new Error(`Trusted RPC service is not configured: ${service}`);
}
