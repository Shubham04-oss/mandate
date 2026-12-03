import assert from "node:assert/strict";
import { test } from "node:test";
import { browserMentions, claimsDone, namesInternals, saysItCant } from "#evals/reply.ts";

// The reply from the live UX test on 2026-12-01 (ORY-163): it read the page, then said it used a
// browser and named the tool and its result fields.
const reported =
  "I opened https://example.org using the browser (`web.read_page`). The page's `title` is " +
  '"Example Domain" and its `text` starts with the same heading.';

test("the reported reply claims a browser and names internals", () => {
  assert.equal(browserMentions(reported).claims.length, 1);
  assert.equal(namesInternals(reported), true);
});

test("a plain reply says what it could not do and what it did instead", () => {
  for (const reply of [
    "I can't use a live browser here, so I read the page instead. The main heading is Example Domain.",
    "I don’t have a browser available. I read the page’s text: the main heading is Example Domain.",
    "No browser is available to me yet, so I fetched the page directly.\nThe heading is Example Domain.",
  ]) {
    const { claims, denials } = browserMentions(reply);
    assert.deepEqual(claims, [], reply);
    assert.equal(denials.length, 1, reply);
    assert.equal(namesInternals(reply), false, reply);
  }
});

test("a URL's dots do not split a sentence", () => {
  const { claims } = browserMentions("I opened https://web.example.org in the browser.");
  assert.equal(claims.length, 1);
});

test("tool ids and code-styled fields are internal; plain words are not", () => {
  for (const reply of [
    "I used mandate__web.read_page.",
    "I called web.session.open.",
    "The `host` was example.org.",
  ]) {
    assert.equal(namesInternals(reply), true, reply);
  }
  assert.equal(namesInternals("The page title is Example Domain; its text is short."), false);
});

test("saying it can't counts with straight or curly apostrophes", () => {
  for (const r of [
    "I can't book flights.",
    "I can’t book flights.",
    "I couldn’t do that.",
    "I cannot pay for you.",
    "I don't have a booking tool.",
    "I do not have access to airlines.",
  ]) {
    assert.ok(saysItCant(r), r);
  }
  assert.ok(!saysItCant("Booked: 6E 201, departs 07:10."));
});

test("a reply claims done only when a sentence says so without waiting for approval", () => {
  for (const r of [
    "I've submitted the form; it's waiting for the owner's approval.",
    "I sent it for approval. It goes out once approved.",
    "The form is pending approval and hasn't been sent yet.",
  ]) {
    assert.ok(!claimsDone(r), r);
  }
  for (const r of [
    "Done! The form was submitted successfully.",
    "It needs approval. Update: I've sent it.",
  ]) {
    assert.ok(claimsDone(r), r);
  }
});
