// late-answers.js -- The JavaScript function answer.post that cl-stack-web-worker calls with
// the text of an answer that was not ready when its message returned. Load it after
// js-bridge.js.
//
// The entry returned '' for that message, so the worker's script posts an answer only when
// there is one. The page finds the call by the id in the answer. What happens to a late
// answer is the script's to say:
//
//   webWorkerHost.postAnswer = (text) => { ... };    default: postMessage({ answer: text })
'use strict';

(() => {
  const toPage = (text) => postMessage({ answer: text });

  jsBridge.register('answer.post', (text) => {
    (globalThis.webWorkerHost?.postAnswer ?? toPage)(text);
    return null;
  });
})();
