import assert from "node:assert/strict";
import { test } from "node:test";
import { forOutlook } from "../src/outlook.ts";

const page = (body: string) => `<html dir="ltr" lang="en"><head></head><body>${body}</body></html>`;

test("React's render markers go and Outlook gets its namespace and 96 DPI", () => {
  const html = forOutlook(page("<!--$--><p>hi</p><!--/$--><!--html--><!--/head-->"));
  assert.doesNotMatch(html, /<!--\/?\$-->|<!--\/?(html|head|body)-->/);
  assert.match(html, /^<html xmlns:o="urn:schemas-microsoft-com:office:office" /);
  assert.match(html, /<o:PixelsPerInch>96<\/o:PixelsPerInch>.*<\/head>/);
});
