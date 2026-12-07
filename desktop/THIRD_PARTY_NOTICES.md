# Third-party notices

Code copied into the Mac app from other projects, with each project's licence. Every copied file
also carries a header naming its source.

## Orca

- Source: https://github.com/stablyai/orca, read at commit 0298197
- Files: `src/third_party/orca/model-id-label.ts` (unchanged),
  `src/third_party/orca/claude-background-run-isolation.ts` (adapted: only the enterprise refusal
  check and the hooks-off settings)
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

## Claude Agent SDK

`@anthropic-ai/claude-agent-sdk` is a dependency, not copied code. Its use is governed by
Anthropic's terms (see its README). The Mac app runs the person's own installed Claude Code
through it and ships none of the SDK's bundled Claude Code binaries.
