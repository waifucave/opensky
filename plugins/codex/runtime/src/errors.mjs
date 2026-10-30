export class SkyError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "SkyError";
    this.code = code;
    this.details = details;
  }
}

export function asSkyError(error) {
  if (error instanceof SkyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new SkyError("driver_error", message);
}
