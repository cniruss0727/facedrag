# FaceDrag

A free photo retouching web app: face sliders, drag to reshape, resize, smooth skin, remove blemishes and copy skin tone.
Everything runs in the browser; photos are never uploaded.

Open it in Safari on an iPhone, then tap Share > Add to Home Screen.

No build step: serve this folder with any web server. Checks are in `tests/engine.html` and `tests/face.html`.

Face detection uses [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache 2.0), included in `vendor/`.
It stays on 0.10.21 on purpose: the 1.5.0 release contains usage logging. The page's Content-Security-Policy
also blocks requests to any other site.
