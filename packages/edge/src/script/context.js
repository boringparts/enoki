(() => {
  const { freeze, values } = Object;
  const { parse, stringify } = JSON;
  const ErrorType = Error;

  function freezeConfig(value) {
    if (value !== null && typeof value === "object") {
      for (const child of values(value)) freezeConfig(child);
      freeze(value);
    }
    return value;
  }

  return (request, input) => {
    async function call(op, target, options, args) {
      const response = parse(await request(stringify({ op, target, options, args })));
      if ("error" in response) throw new ErrorType(response.error);
      return response.value;
    }

    return freeze({
      now: input.now,
      meta: freeze(input.meta),
      config: freezeConfig(input.config),
      fs: freeze({
        readText: (path, opts) => call("readText", path, opts),
        readJson: (path) => call("readJson", path),
        exists: (path) => call("exists", path),
        stat: (path) => call("stat", path),
        readDir: (path) => call("readDir", path),
      }),
      net: freeze({
        icmpPing: (target, opts) => call("icmpPing", target, opts),
        tcpConnect: (target, opts) => call("tcpConnect", target, opts),
        tlsInspect: (target, opts) => call("tlsInspect", target, opts),
        httpRequest: (url, opts) => call("httpRequest", url, opts),
        dnsLookup: (name, opts) => call("dnsLookup", name, opts),
        unixSocketHttp: (socketPath, urlPath, opts) => call("unixSocketHttp", socketPath, opts, urlPath),
      }),
      exec: (bin, args, opts) => call("exec", bin, opts, args),
    });
  };
})()
