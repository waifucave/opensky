function boundSky() {
  const sky = globalThis.__openskySky;
  if (!sky) {
    throw new Error("@oai/sky is bound only inside an opensky REPL");
  }
  return sky;
}

export const sky = new Proxy({}, {
  get(_target, prop) {
    const real = boundSky();
    const value = real[prop];
    return typeof value === "function" ? value.bind(real) : value;
  },
});

export default { sky };
