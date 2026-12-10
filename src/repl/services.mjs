export async function handleTrustedRpc(_sky, service, request) {
  if (service === "sky") {
    throw new Error("[object Object]");
  }
  if (service === "browser") {
    if (request == null || typeof request !== "object" || typeof request.type !== "string") {
      throw new Error("Unsupported browser service request");
    }
    return { ok: true, type: request.type };
  }
  throw new Error(`Trusted RPC service is not configured: ${service}`);
}
