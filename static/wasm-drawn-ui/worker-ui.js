// The worker's side, loaded by the worker that app-package-backend-pwa writes: the canvas goes
// to Lisp as "main", and what Lisp tells the host in the page goes back as { note }.
'use strict';

pwaWorker.ontransfer = ({ canvas }) => htmlCanvas.attach('main', canvas);
renderedUi.install(jsBridge, (note) => pwaWorker.post({ note }));
