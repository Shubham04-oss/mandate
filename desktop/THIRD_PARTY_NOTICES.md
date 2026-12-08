# Third-party notices

Code copied into the Mac app from other projects, with each project's licence. Every copied file
also carries a header naming its source.

## Orca

- Source: https://github.com/stablyai/orca, read at commit 0298197
- Files: `src/third_party/orca/model-id-label.ts` (unchanged),
  `src/third_party/orca/claude-background-run-isolation.ts` (adapted: only the enterprise refusal
  check and the hooks-off settings),
  `src/third_party/orca/codex-read-only-app-server-args.ts` (unchanged),
  `src/third_party/orca/codex-structured-read-only.ts` (adapted: the features-off list and the
  check that switches off the person's own MCP servers),
  `src/third_party/orca/codex-error-info.ts` (adapted: the error-variant reader and the sign-out
  test),
  `src/third_party/orca/antigravity-quota-words.ts` (unchanged),
  `src/third_party/orca/provider-reset-wait.ts` (unchanged),
  `src/third_party/orca/antigravity-quota-notice.ts` (adapted: the notice test, and the quota
  failure reduced to when the limit lifts)
- Licence: MIT, below and in `src/third_party/orca/LICENSE`

```
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## T3 Code

- Source: https://github.com/pingdotgg/t3code, read at commit 4215e0d
- Files: `src/third_party/t3code/codex-app-server-protocol.ts` (adapted: the `codex app-server`
  message types a turn uses, from `packages/effect-codex-app-server/src/_generated/`, as plain
  TypeScript types),
  `src/third_party/t3code/acp-protocol.ts` (adapted: the ACP v1 message types and method names a
  turn uses, from `packages/effect-acp/src/_generated/`, as plain TypeScript types)
- Licence: MIT, below and in `src/third_party/t3code/LICENSE`

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Claude Agent SDK

`@anthropic-ai/claude-agent-sdk` is a dependency, not copied code. Its use is governed by
Anthropic's terms (see its README). The Mac app runs the person's own installed Claude Code
through it and ships none of the SDK's bundled Claude Code binaries.
