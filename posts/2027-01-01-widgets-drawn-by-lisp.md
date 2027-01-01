---
title: Widgets drawn by Lisp
date: 2027-01-01 14:10
tags: [lisp, cl-stack, wasm]
---

I wanted to see if Common Lisp could draw a whole user interface in the browser by itself. So here is [a page where it does](wasm-drawn-ui/). Buttons, text fields, lists and menus are all painted on one canvas by Lisp running in a web worker. There is no server behind it, and after the first visit it starts offline too.

It is alpha quality. I have only tested it in Chrome, and on a phone you can't scroll a long list by dragging it yet. It is also not accessible: a screen reader finds one labelled canvas and nothing inside. That needs fixing before anyone uses this for real work.

An AI did most of the typing. The [source is here](https://github.com/egao1980/cl-stack-demos/tree/main/harness/web-worker-drawn-ui).
