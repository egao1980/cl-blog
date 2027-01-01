// web-worker.js -- The JavaScript functions that cl-stack-web-worker calls: timer.set,
// console.log and config.get. Load it after js-bridge.js.
//
// The worker's script may change the two things that belong to the page:
//
//   webWorkerHost.config = { greeting: 'Hello' };      what config.get returns
//   webWorkerHost.postRecord = (record) => { ... };    a log record for the page;
//                                                      default: postMessage({ log: record })
'use strict';

(() => {
  const LONGEST = 0x7fffffff; // setTimeout with a longer delay fires at once

  const host = globalThis.webWorkerHost = {
    config: {},
    postRecord: (record) => postMessage({ log: record }),
  };

  jsBridge.register('timer.set', ({ ms }, call) => {
    if (!(ms >= 0)) {
      throw new RangeError(`not a number of milliseconds: ${ms}`);
    }
    let timer;
    const wait = (left) => {
      const now = Math.min(left, LONGEST);
      timer = setTimeout(() => (left > now ? wait(left - now) : call.emit(null)), now);
    };
    wait(ms);
    call.signal.addEventListener('abort', () => clearTimeout(timer));
  }, { async: true });

  const METHODS = { trace: 'debug', debug: 'debug', info: 'info', warn: 'warn', error: 'error', fatal: 'error' };

  jsBridge.register('console.log', (record) => {
    const { level, logger, msg, fields, page } = record;
    const values = fields && Object.keys(fields).length > 0 ? [fields] : [];
    console[METHODS[level] ?? 'log'](`${logger}: ${msg}`, ...values);
    if (page) {
      host.postRecord(record);
    }
    return null;
  });

  jsBridge.register('config.get', () => host.config);
})();
