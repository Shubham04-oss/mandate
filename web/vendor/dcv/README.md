# Amazon DCV Web Client SDK (vendored)

The live browser view (`/browser/{id}`) draws AgentCore Browser's live view with Amazon's DCV
Web Client SDK. These files are copied unchanged from the npm package `bedrock-agentcore@0.4.7`,
`dist/src/tools/browser/live-view/nice-dcv-web-client-sdk/dcvjs-esm/`:

- `vendor/dcv/dcv.js`: the client, imported only by the live view, so it loads only on that page.
- `public/dcv-sdk/dcv/*` and `public/dcv-sdk/lib/*`: decoder workers and their libraries, which the
  client loads at runtime from `baseUrl` (`/dcv-sdk`) through `blob:` workers (hence the CSP's
  `worker-src 'self' blob:`).

Only the client is vendored: the package's own `BrowserLiveView` also needs `dcv-ui`, which brings
AWS Cloudscape and its global styles, and the package itself brings servers and the AWS SDK.

The SDK is under the NICE/Amazon DCV EULA (`EULA.txt`), not an open-source licence; third-party
notices are in `third-party-licenses.txt`. Section 10 lets us use, reproduce and distribute the SDK
if we keep its notices, ship the EULA with every copy (it's here and at `/dcv-sdk/EULA.txt`), and
have each end user agree to the EULA before using it, which Oryxa's terms of service must cover.
To update, copy the same folder from a newer package.
