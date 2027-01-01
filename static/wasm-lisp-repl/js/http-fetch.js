// http-fetch.js -- The JavaScript half of http-backend-fetch: HTTP requests of a Lisp
// image in a web worker. Load it after js-bridge.js.
//
//   http.refusedHeaders   { headers } -> the names the browser does not let a script set
//   http.send             a synchronous XMLHttpRequest: the whole response
//   http.fetch            fetch: the response as later results; canceled by call.signal
//
// A request is { method, url, headers: [[name, value]], credentials, cache,
// timeoutMs, readTimeoutMs, maxBody, stream }; null for what is not set. CACHE is the
// browser's cache mode, for http.fetch only: XMLHttpRequest has none. A response is { status, url,
// headers }. Bodies are octets beside the value: a request's when it has one, a response's
// when it is not empty. With STREAM, http.fetch emits the response without a body, one
// result with octets for each chunk, and one without, { end: true }.
//
// A failure has one of these names; Lisp maps them to conditions: TimeoutError,
// NetworkError, IncompleteResponse, ResponseTooLarge. Any other name is a request the
// browser refuses to make.
'use strict';

(() => {
  const named = (name, message) => Object.assign(new Error(message), { name });

  // Why a request got no response. A browser tells a script only that it failed.
  function networkError(error, url) {
    const here = globalThis.location?.origin;
    const there = new URL(url, globalThis.location?.href).origin;
    const reasons = here === undefined || here === there
      ? `no connection to ${there}, it broke, or too many redirects`
      : `no connection to ${there}, or that server does not allow requests from ${here} (CORS)`;
    const message = error.message.replace(/\.?$/, '.'); // some browsers end it with a full stop
    return named('NetworkError', `${message} The browser does not say why: ${reasons}.`);
  }

  const timeoutError = (what, ms) => named('TimeoutError', `${what} ${ms / 1000} s`);
  const tooLarge = (octets) => named('ResponseTooLarge', `a body of ${octets} octets or more`);

  jsBridge.register('http.refusedHeaders', ({ headers }) => {
    const { headers: kept } = new Request('http://localhost/', { headers });
    return headers.map(([name]) => name).filter((name) => !kept.has(name));
  });

  // VALUE with BYTES beside it, unless there are none.
  const withBody = (value, bytes) => jsBridge.withOctets(value, bytes.length ? [bytes] : []);

  jsBridge.register('http.send', ({ method, url, headers, credentials, timeoutMs, maxBody }, { octets: [body] }) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    xhr.responseType = 'arraybuffer';
    xhr.timeout = timeoutMs ?? 0;
    xhr.withCredentials = credentials === 'include';
    for (const [name, value] of headers) xhr.setRequestHeader(name, value);
    try {
      xhr.send(body);
    } catch (error) {
      if (error.name === 'TimeoutError') throw timeoutError('the request took more than', timeoutMs);
      throw error.name === 'NetworkError' ? networkError(error, url) : error;
    }
    const bytes = new Uint8Array(xhr.response ?? 0);
    if (maxBody !== null && bytes.length > maxBody) throw tooLarge(bytes.length);
    const lines = xhr.getAllResponseHeaders().split('\r\n').filter((line) => line !== '');
    return withBody({
      status: xhr.status,
      url: xhr.responseURL,
      headers: lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]),
    }, bytes);
  });

  async function run({ method, url, headers, credentials, cache, timeoutMs, readTimeoutMs, maxBody, stream }, call) {
    const controller = new AbortController();
    call.signal.addEventListener('abort', () => controller.abort());
    const abortAfter = (ms, what) => (ms === null ? undefined : setTimeout(
      () => controller.abort(timeoutError(what, ms)), ms));
    const total = abortAfter(timeoutMs, 'the request took more than');
    let idle;
    // Wait for one step of the exchange, for at most the read timeout.
    const step = async (promise, failure) => {
      idle = abortAfter(readTimeoutMs, 'no data for');
      try {
        return await promise;
      } catch (error) {
        throw controller.signal.aborted ? controller.signal.reason : failure(error);
      } finally {
        clearTimeout(idle);
      }
    };
    try {
      const request = new Request(url, {
        method, headers, body: call.octets[0], credentials, cache, signal: controller.signal,
      });
      const response = await step(fetch(request), (error) => networkError(error, url));
      const head = { status: response.status, url: response.url, headers: [...response.headers] };
      if (stream) call.emit(head, { more: true });
      const reader = response.body?.getReader();
      const chunks = [];
      let octets = 0;
      while (reader) {
        const { done, value } = await step(reader.read(), (error) => named('IncompleteResponse',
          `the response broke off after ${octets} octets of its body: ${error.message}`));
        if (done) break;
        octets += value.length;
        if (stream) {
          call.emit(null, { more: true, octets: [value] });
        } else if (maxBody !== null && octets > maxBody) {
          controller.abort();
          throw tooLarge(octets);
        } else {
          chunks.push(value);
        }
      }
      if (stream) {
        call.emit({ end: true });
      } else {
        const bytes = new Uint8Array(octets);
        let at = 0;
        for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
        call.emit(withBody(head, bytes));
      }
    } catch (error) {
      call.fail(error);
    } finally {
      clearTimeout(total);
    }
  }

  jsBridge.register('http.fetch', (request, call) => { run(request, call); }, { async: true });
})();
