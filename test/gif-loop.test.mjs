import test from "node:test";
import assert from "node:assert/strict";
import { forceGifLoop } from "../web/imaging.js";
import { GIFEncoder } from "../web/vendor/gifenc.esm.js";
import { GifReader } from "../web/vendor/omggif.js";

function makeGif(repeat) {
  const enc = GIFEncoder();
  const pal = [[0,0,0],[255,0,0]];
  for (let i = 0; i < 3; i++) enc.writeFrame(new Uint8Array(16).fill(i % 2), 4, 4, { palette: i === 0 ? pal : undefined, delay: 100, repeat });
  enc.finish();
  return enc.bytes();
}
const hasNetscape = (b) => Buffer.from(b).includes(Buffer.from("NETSCAPE2.0"));

test("adds loop block to a play-once GIF", () => {
  const once = makeGif(-1);
  assert.equal(hasNetscape(once), false);
  const fixed = forceGifLoop(once);
  assert.equal(hasNetscape(fixed), true);
  const r = new GifReader(fixed);
  assert.equal(r.numFrames(), 3);
  assert.equal(r.loopCount(), 0);
});
test("sets a finite loop count to forever", () => {
  const twice = makeGif(2);
  assert.equal(new GifReader(twice).loopCount(), 2);
  const fixed = forceGifLoop(twice);
  assert.equal(fixed.length, twice.length);
  assert.equal(new GifReader(fixed).loopCount(), 0);
});
test("leaves looping GIFs and non-GIFs alone", () => {
  const loop = makeGif(0);
  assert.equal(forceGifLoop(loop), loop);
  const jpg = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
  assert.equal(forceGifLoop(jpg), jpg);
});
