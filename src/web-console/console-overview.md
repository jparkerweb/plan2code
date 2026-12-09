# Visual overview

The console points here when a send carries `__overview`: the person pressed Draw.

`{"session":[{"i":"__overview","picture":"plan","note":"..."}]}`. `picture` is `map`, `plan`, `xray-explain`, `xray-spots` or `diagnose`; `note` is what they want shown (may be empty). No question to answer and no hop: draw, then go back to what you were doing.

Post these, in order:

1. At once: `{"overview":{"state":"drawing","picture":"plan"},"agent":{"activity":"Drawing the plan picture"}}`.
2. Saved: `{"overview":{"state":"done","picture":"plan","file":"plan.html","where":"spec","drawn":"<ISO time>","gaps":0}}`. `where` is `spec` (`specs/<spec>/overviews/`) or `machine` (this project's folder on this machine); `gaps` is the check's count.
3. Or it could not be drawn: `{"overview":{"state":"failed","picture":"plan","reason":"<one line>"}}`.

The page opens the picture by itself and shows the notice; never open it yourself.

Draw by your skill's drawing reference (`references/visual-overview.md`).
