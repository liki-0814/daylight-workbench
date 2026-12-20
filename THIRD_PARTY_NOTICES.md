# Third-party notices

The root MIT license applies to Daylight's original code. Third-party code and
dependencies retain their own copyright notices and license terms.
The vendored Marked and DOMPurify files have been modified to remove non-license comments and source map directives.

| Component | Version | Use | License |
| --- | --- | --- | --- |
| [Marked](https://github.com/markedjs/marked) | 18.0.14 | Vendored browser Markdown parser in `public/components/marked.js` | [MIT and included Markdown notice](licenses/marked-LICENSE) |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.4.16 | Vendored browser HTML sanitizer in `public/components/purify.js` | [Apache-2.0 OR MPL-2.0](licenses/dompurify-LICENSE) |
| [Undici](https://github.com/nodejs/undici) | 8.12.3 | Shared HTTP/HTTPS proxy transport for source login and API requests | [MIT](licenses/undici-LICENSE) |
| [Zod](https://github.com/colinhacks/zod) | 4.6.7 | npm dependency for schema validation | [MIT](licenses/zod-LICENSE) |
| [Qoder Agent SDK](https://docs.qoder.com/cli) | 1.0.58 | Development only, for the extension client verification script | [Qoder Product Service Terms](licenses/qoder-agent-sdk-LICENSE) |

Vendored browser files preserve their upstream license headers. The `licenses/`
directory contains the license notices shipped with these versions. The Qoder
Agent SDK remains subject to its own terms and is excluded from the runtime bundle.

Other transitive dependencies are listed in `package-lock.json`. Their license
files remain in their installed package directories. The macOS build preserves
the bundled packages' license files and includes Daylight's notices.

Node.js, Pi, Codex CLI, Qoder CLI, Grok CLI and AGY are external installations. Their
licenses and service terms apply separately.

## Source icons

The Codex, Antigravity and Kimi icons come from [Lobe Icons](https://github.com/lobehub/lobe-icons) under the [MIT license](licenses/lobe-icons-LICENSE). The Copilot icon comes from [GitHub Octicons](https://github.com/primer/octicons/blob/main/icons/copilot-24.svg) under the [MIT license](licenses/octicons-LICENSE).

[QwenWork](https://qwenwork.cn/), [WorkBuddy](https://www.workbuddy.cn/), [Qoder](https://qoder.com/), [Qoder CN](https://qoder.cn/) (macOS application icon) and [Grok](https://grok.com/) use their respective product marks to identify integrations. All brand marks belong to their respective owners.
