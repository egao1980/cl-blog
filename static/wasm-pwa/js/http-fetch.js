// http-fetch.js -- The JavaScript half of http-backend-fetch: HTTP requests of a Lisp
// image in a web worker. Load it after js-bridge.js.
//
//   http.refusedHeaders   { headers } -> the names the browser does not let a script set
//   http.send             a synchronous XMLHttpRequest: the whole response
//   http.fetch            fetch: the response as later results; canceled by call.signal
//
// A request is { method, url, headers: [[name, value]], body, credentials, timeoutMs,
// readTimeoutMs, maxBody, stream }; null for what is not set. BODY is base64. A response
// is { status, url, headers, body }, where a body is { text } when its bytes are UTF-8,
// else { base64 }. With STREAM, http.fetch emits the response without a body, one
// { body } for each chunk, and { end: true }.
//
// A failure has one of these names; Lisp maps them to conditions: TimeoutError,
// NetworkError, IncompleteResponse, ResponseTooLarge. Any other name is a request the
// browser refuses to make.
'use strict';

(() => {
  const named = (name, message) => Object.assign(new Error(message), { name });

  const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  function encodeBody(bytes) {
    try {
      return { text: strictUtf8.decode(bytes) };
    } catch {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return { base64: btoa(binary) };
    }
  }

  const decodeBody = (base64) =>
    (base64 === null ? null : Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));

  // Why a request got no response. A browser tells a script only that it failed.
  function networkError(error, url) {
    const here = globalThis.location?.origin;
    const there = new URL(url, globalThis.location?.href).origin;
    const reasons = here === undefined || here === there
      ? `no connection to ${there}, it broke, or too many redirects`
      : `no connection to ${there}, or that server does not allow requests from ${here} (CORS)`;
    return named('NetworkError', `${error.message} The browser does not say why: ${reasons}.`);
  }

  const timeoutError = (what, ms) => named('TimeoutError', `${what} ${ms / 1000} s`);
  const tooLarge = (octets) => named('ResponseTooLarge', `a body of ${octets} octets or more`);

  jsBridge.register('http.refusedHeaders', ({ headers }) => {
    const { headers: kept } = new Request('http://localhost/', { headers });
    return headers.map(([name]) => name).filter((name) => !kept.has(name));
  });

  jsBridge.register('http.send', ({ method, url, headers, body, credentials, timeoutMs, maxBody }) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    xhr.responseType = 'arraybuffer';
    xhr.timeout = timeoutMs ?? 0;
    xhr.withCredentials = credentials === 'include';
    for (const [name, value] of headers) xhr.setRequestHeader(name, value);
    try {
      xhr.send(decodeBody(body));
    } catch (error) {
      if (error.name === 'TimeoutError') throw timeoutError('the request took more than', timeoutMs);
      throw error.name === 'NetworkError' ? networkError(error, url) : error;
    }
    const bytes = new Uint8Array(xhr.response ?? 0);
    if (maxBody !== null && bytes.length > maxBody) throw tooLarge(bytes.length);
    const lines = xhr.getAllResponseHeaders().split('\r\n').filter((line) => line !== '');
    return {
      status: xhr.status,
      url: xhr.responseURL,
      headers: lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]),
      body: encodeBody(bytes),
    };
  });

  async function run({ method, url, headers, body, credentials, timeoutMs, readTimeoutMs, maxBody, stream }, call) {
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
        method, headers, body: decodeBody(body), credentials, signal: controller.signal,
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
          call.emit({ body: encodeBody(value) }, { more: true });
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
        call.emit({ ...head, body: encodeBody(bytes) });
      }
    } catch (error) {
      call.fail(error);
    } finally {
      clearTimeout(total);
    }
  }

  jsBridge.register('http.fetch', (request, call) => { run(request, call); }, { async: true });
})();
