# Lissome

A free photo retouching web app: face sliders, drag to reshape, resize, smooth skin, remove blemishes and copy skin tone.
Everything runs in the browser; photos are never uploaded.

Open it in Safari on an iPhone, then tap Share > Add to Home Screen.

Edit the files in `src/`, then run `./release.sh`. It copies them to `releases/<id>/` and points `index.html` at
that folder. Releases never change, so a phone can't end up mixing files from two versions, whatever it has cached.
Serve this folder with any web server. Checks are in `tests/engine.html`, `tests/face.html` and `tests/save.html`.

Face detection uses [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache 2.0), included in `vendor/`.
It stays on 0.10.21 on purpose: the 1.5.0 release contains usage logging. The page's Content-Security-Policy
also blocks requests to any other site.
